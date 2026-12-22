import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

/**
 * Every engine git process starts through `execFileAsync` (or `execFileBytes`) in
 * `@archon/git`: that is where a git call gets its bound, its credential env and its
 * `GitFailure`. This check refuses engine source that starts git itself, through
 * `child_process` or `Bun.spawn`, so a new git call cannot run without a bound.
 *
 * A start is a call of a `child_process` function (imported by name or as a namespace, or
 * wrapped in `promisify`) or of `Bun.spawn`/`Bun.spawnSync`, whose command is the literal
 * `'git'`, an array starting with it, or a command string starting with `git `. A command held
 * in a variable is not seen; the check guards against the plain call, not against evasion.
 *
 * It also refuses the `git worktree` and `git branch` commands that read every worktree's admin
 * entry anywhere but `runWorktreeCommand`, which owns the wait for an entry another start is
 * still writing. It looks at any array holding the arguments, not only at an `execFileAsync`
 * call, so one built in a variable or passed to a runner is seen too.
 *
 * `git fetch` reads the entries as well, and `fetchWithRetry` owns its wait. The check refuses
 * the literal `'fetch'` as an array element or a call argument anywhere else.
 */

const ROOT = resolve(import.meta.dir, '..');

/**
 * Files that may start git directly, each with why. The primitive in `packages/git/src/exec.ts`
 * is not listed: it starts whatever command it is given, never a literal `git`.
 */
export const ALLOWED: ReadonlyMap<string, string> = new Map([
  [
    'packages/git/src/git-failure.ts',
    "inspects a failed call's config under that call's deadline; cannot import exec.ts (cycle)",
  ],
  [
    'packages/git/src/credential-helper-env.ts',
    "the credential-helper probe, run under the call's deadline; cannot import exec.ts (cycle)",
  ],
  [
    'packages/isolation/src/providers/git-hook-support.ts',
    'a probe of the installed git that only tests import',
  ],
]);

/** The one file that may spell a command that reads worktree entries. */
export const WORKTREE_COMMAND_FILE = 'packages/git/src/worktree-command.ts';

/** The one file that may spell a `git fetch`. */
export const FETCH_FILE = 'packages/git/src/fetch.ts';

/** Files that may fetch without the owner's wait, each with why. */
export const FETCH_ALLOWED: ReadonlyMap<string, string> = new Map([
  [
    'packages/cli/src/commands/plugin-pack.ts',
    'fetches into a bare repository it has just created, which has no linked worktrees',
  ],
]);

/** `git worktree` subcommands that read every entry; `prune` succeeds on a half-written one. */
const ENTRY_READERS = new Set(['add', 'list', 'lock', 'unlock', 'remove', 'move', 'repair']);
/** `git branch` options that succeed on a half-written entry; any other is refused. */
const SAFE_BRANCH_OPTIONS = new Set(['--no-track', '--set-upstream-to', '--show-current']);

const CHILD_PROCESS = new Set(['child_process', 'node:child_process']);
const STARTERS = new Set(['execFile', 'execFileSync', 'spawn', 'spawnSync', 'exec', 'execSync']);

/** Test code may start git as it likes: it sets up fixtures, not engine calls. */
export function isTestSource(file: string): boolean {
  return (
    /\.(?:test|spec|conformance)\.ts$/.test(file) ||
    /(?:^|\/)(?:test-utils|test-harness)\.ts$/.test(file) ||
    /\/(?:test|test-support|test-fixtures|__tests__|fixtures)\//.test(file)
  );
}

function startsGit(command: ts.Expression | undefined): boolean {
  if (command === undefined) return false;
  if (ts.isStringLiteralLike(command))
    return command.text === 'git' || command.text.startsWith('git ');
  if (ts.isArrayLiteralExpression(command)) {
    const first = command.elements[0];
    return first !== undefined && ts.isStringLiteralLike(first) && first.text === 'git';
  }
  return false;
}

/** Every local name `source` imports from `child_process`: functions, defaults, namespaces. */
function childProcessNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !CHILD_PROCESS.has(statement.moduleSpecifier.text)
    )
      continue;
    const clause = statement.importClause;
    if (clause?.name) names.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (!bindings) continue;
    const bound = ts.isNamespaceImport(bindings) ? [bindings] : bindings.elements;
    for (const binding of bound) names.add(binding.name.text);
  }
  return names;
}

/** The name `node` binds to `promisify(<starter>)`, which starts processes too. */
function promisifiedStarter(
  node: ts.Node,
  isStarter: (callee: ts.Expression) => boolean
): string | undefined {
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return undefined;
  const init = node.initializer;
  if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression)) return undefined;
  const wrapped = init.arguments[0];
  return init.expression.text === 'promisify' && wrapped !== undefined && isStarter(wrapped)
    ? node.name.text
    : undefined;
}

/** Whether an array spells a git command that reads every worktree's admin entry. */
function readsWorktreeEntries(node: ts.ArrayLiteralExpression): boolean {
  return node.elements.some((element, index) => {
    const next = node.elements[index + 1];
    if (!ts.isStringLiteralLike(element) || !next || !ts.isStringLiteralLike(next)) return false;
    if (element.text === 'worktree') return ENTRY_READERS.has(next.text);
    return (
      element.text === 'branch' && next.text.startsWith('-') && !SAFE_BRANCH_OPTIONS.has(next.text)
    );
  });
}

/** The `line: message` of each command in `text` that only `runWorktreeCommand` may run. */
export function checkWorktreeCommands(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const failures: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isArrayLiteralExpression(node) && readsWorktreeEntries(node)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      failures.push(
        `${file}:${line} runs a git command that reads every worktree's entry; use runWorktreeCommand from @archon/git/worktree-command, which waits out an entry another start is writing`
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return failures;
}

/** Whether a node hands on the word `fetch` as a command's argument: in an array or a call. */
function spellsFetch(node: ts.Node): boolean {
  if (!ts.isStringLiteralLike(node) || node.text !== 'fetch') return false;
  return (
    ts.isArrayLiteralExpression(node.parent) ||
    (ts.isCallExpression(node.parent) && node.parent.arguments.includes(node))
  );
}

/** The `line: message` of each `git fetch` in `text` that only `fetchWithRetry` may run. */
export function checkFetches(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const failures: string[] = [];
  const visit = (node: ts.Node): void => {
    if (spellsFetch(node)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      failures.push(
        `${file}:${line} runs git fetch, which reads every worktree's entry; use fetchWithRetry from @archon/git, which waits out an entry another start is writing`
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return failures;
}

/** The `line: message` of each place `source` starts git itself. */
export function checkSource(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  // A named import is called directly; a default or namespace import as `cp.spawn`.
  const starters = childProcessNames(source);
  const isStarter = (callee: ts.Expression): boolean => {
    if (ts.isIdentifier(callee)) return starters.has(callee.text);
    if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return false;
    const owner = callee.expression.text;
    const name = callee.name.text;
    if (owner === 'Bun') return name === 'spawn' || name === 'spawnSync';
    return starters.has(owner) && STARTERS.has(name);
  };

  const failures: string[] = [];
  const visit = (node: ts.Node): void => {
    const wrapper = promisifiedStarter(node, isStarter);
    if (wrapper) starters.add(wrapper);
    if (ts.isCallExpression(node) && isStarter(node.expression) && startsGit(node.arguments[0])) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      failures.push(
        `${file}:${line} starts git directly; use execFileAsync from @archon/git (execFileBytes from @archon/git/exec for bytes), which bounds every git call`
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return failures;
}

export function checkRepository(root = ROOT): string[] {
  const failures: string[] = [];
  const files = [...new Bun.Glob('packages/*/src/**/*.ts').scanSync({ cwd: root })]
    .map(file => file.replaceAll('\\', '/'))
    .filter(file => !isTestSource(file) && !file.endsWith('.d.ts'));
  for (const file of files) {
    const text = readFileSync(resolve(root, file), 'utf8');
    const starts = checkSource(file, text);
    if (!ALLOWED.has(file)) failures.push(...starts);
    else if (starts.length === 0)
      failures.push(`${file} no longer starts git; remove it from ALLOWED in check-git-exec.ts`);
    if (file !== WORKTREE_COMMAND_FILE) failures.push(...checkWorktreeCommands(file, text));
    else if (checkWorktreeCommands(file, text).length === 0)
      failures.push(`${file} no longer spells a worktree command; update check-git-exec.ts`);
    const fetches = checkFetches(file, text);
    if (file !== FETCH_FILE && !FETCH_ALLOWED.has(file)) failures.push(...fetches);
    else if (fetches.length === 0)
      failures.push(`${file} no longer spells a git fetch; update check-git-exec.ts`);
  }
  if (!files.includes(WORKTREE_COMMAND_FILE))
    failures.push(`${WORKTREE_COMMAND_FILE} owns the worktree commands but does not exist`);
  for (const file of ALLOWED.keys())
    if (!files.includes(file)) failures.push(`${file} is allowed to start git but does not exist`);
  for (const file of [FETCH_FILE, ...FETCH_ALLOWED.keys()])
    if (!files.includes(file)) failures.push(`${file} may spell a git fetch but does not exist`);
  return failures;
}

if (import.meta.main) {
  const failures = checkRepository();
  if (failures.length > 0) {
    console.error(`git exec check failed:\n  ${failures.join('\n  ')}`);
    process.exit(1);
  }
  console.log('git exec check passed');
}

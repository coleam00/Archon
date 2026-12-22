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
    const starts = checkSource(file, readFileSync(resolve(root, file), 'utf8'));
    if (!ALLOWED.has(file)) failures.push(...starts);
    else if (starts.length === 0)
      failures.push(`${file} no longer starts git; remove it from ALLOWED in check-git-exec.ts`);
  }
  for (const file of ALLOWED.keys())
    if (!files.includes(file)) failures.push(`${file} is allowed to start git but does not exist`);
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

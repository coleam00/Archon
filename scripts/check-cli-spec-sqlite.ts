import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { gitOutput } from './check-test-cleanup-drift';

/**
 * CLI integration tests open `archon.db` only through `packages/cli/src/test-support/archon-db.ts`.
 * A raw `bun:sqlite` handle has busy timeout 0, so a read that lands while a run's detached
 * executor writes throws SQLITE_BUSY and fails a shard the change never touched. The check
 * refuses the module rather than matching `new Database(` text, so an alias or a path held in a
 * variable cannot slip past it. Type-only imports stay allowed for annotating a handle.
 */

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_SOURCE = 'packages/cli/src/';
const TEST_SUPPORT = `${CLI_SOURCE}test-support/`;
export const ARCHON_DB_HELPER = `${TEST_SUPPORT}archon-db.ts`;
const INTEGRATION_TEST = /\.integration\.(?:spec|test)\.ts$/;
const SQLITE = 'bun:sqlite';

export interface SqliteViolation {
  file: string;
  line: number;
}

/** Whether `file` (repository-relative, `/`-separated) is held to the rule. */
export function inScope(file: string): boolean {
  if (!file.startsWith(CLI_SOURCE) || file === ARCHON_DB_HELPER) return false;
  return INTEGRATION_TEST.test(file) || (file.startsWith(TEST_SUPPORT) && file.endsWith('.ts'));
}

function isTypeOnly(clause: ts.ImportClause | undefined): boolean {
  if (clause === undefined) return false;
  if (clause.isTypeOnly) return true;
  const bindings = clause.namedBindings;
  return (
    clause.name === undefined &&
    bindings !== undefined &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every(element => element.isTypeOnly)
  );
}

function isSqliteLoad(call: ts.CallExpression): boolean {
  const [specifier] = call.arguments;
  const loads =
    call.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(call.expression) && call.expression.text === 'require');
  return (
    loads &&
    specifier !== undefined &&
    ts.isStringLiteralLike(specifier) &&
    specifier.text === SQLITE
  );
}

/** Every runtime load of `bun:sqlite` in `source`; none when `file` is out of scope. */
export function checkSource(file: string, source: string): SqliteViolation[] {
  if (!inScope(file)) return [];
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const violations: SqliteViolation[] = [];
  const report = (node: ts.Node): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    violations.push({ file, line: line + 1 });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === SQLITE &&
      !isTypeOnly(node.importClause)
    ) {
      report(node);
    } else if (ts.isCallExpression(node) && isSqliteLoad(node)) {
      report(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

/**
 * In-scope working-tree files under the CLI source, tracked and untracked, excluding ignored
 * paths and tracked files deleted from the working tree.
 */
function cliSources(root: string): string[] {
  const args = ['--', CLI_SOURCE];
  return [
    ...gitOutput(['ls-files', ...args], root).split('\n'),
    ...gitOutput(['ls-files', '--others', '--exclude-standard', ...args], root).split('\n'),
  ].filter(file => inScope(file) && existsSync(join(root, file)));
}

export function checkRepository(root = REPO_ROOT): string[] {
  return cliSources(root).flatMap(file =>
    checkSource(file, readFileSync(join(root, file), 'utf8')).map(
      ({ line }) =>
        `${file}:${line} loads bun:sqlite; open archon.db with readArchonDb or writeArchonDb from ${ARCHON_DB_HELPER}, which wait out a running executor's write lock instead of failing with SQLITE_BUSY`
    )
  );
}

if (import.meta.main) {
  const failures = checkRepository();
  if (failures.length > 0) {
    console.error(
      ['Raw archon.db access in CLI integration tests:', ...failures.map(f => `  ${f}`)].join('\n')
    );
    process.exit(1);
  }
  console.log('CLI integration test SQLite check passed.');
}

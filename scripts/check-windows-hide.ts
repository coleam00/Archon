/**
 * A console program started on Windows without `windowsHide` opens a window even when its
 * parent has none, and a background workflow run then steals focus. This check walks each
 * spawn-family call under `packages/` with the TypeScript parser and requires
 * `windowsHide: true` in the call's options object, or a `windows-hide-exempt: <reason>`
 * comment on the call's line, the line above it, or inside its arguments.
 *
 * Test, fixture and support files are skipped: they run from the test runner's console, and
 * their spawns are scaffolding rather than product processes.
 *
 * `--scope <dir>` (repeatable; `check:changed` passes it) checks only the files under those
 * directories. Without one, it checks `packages/`.
 *
 * Limits: a call through a local wrapper is judged at the wrapper's own spawn; an options
 * value the checker cannot read (a parameter, a non-const variable, a spread of one) is a
 * violation unless exempted; a spawn reached through a dynamic import or a re-export is missed.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CHECKED_FILE = /\.(?:[cm]?ts|tsx)$/;
const SKIPPED =
  /(?:^|\/)(?:__tests__|tests?|test-support|test-fixtures|fixtures)(?:\/|$)|\.(?:test|spec)\.[cm]?tsx?$/;
const SKIPPED_DIRECTORY = new Set(['node_modules', '.tsbuild', 'dist', 'build']);
const CHILD_PROCESS = /^(?:node:)?child_process$/;
const SPAWNERS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']);
const BUN_SPAWNERS = new Set(['spawn', 'spawnSync']);
const EXEMPT = /windows-hide-exempt:\s*\S/;

export interface Violation {
  file: string;
  line: number;
  spawner: string;
}

interface Bindings {
  /** Local name to the `node:child_process` function it imports. */
  names: Map<string, string>;
  /** Names bound to the module object (`import * as cp`, default import, `require`). */
  namespaces: Set<string>;
  /** Const objects a call can read as its options. */
  objects: Map<string, ts.ObjectLiteralExpression>;
}

function nameOf(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;
}

function addBinding(bindings: Bindings, local: string, imported: string): void {
  if (SPAWNERS.has(imported)) bindings.names.set(local, imported);
}

function requireChildProcess(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'require' &&
    node.arguments.length === 1 &&
    ts.isStringLiteralLike(node.arguments[0]) &&
    CHILD_PROCESS.test(node.arguments[0].text)
  );
}

/** The file's child-process bindings and the const objects a call may pass as options. */
function readBindings(source: ts.SourceFile): Bindings {
  const bindings: Bindings = { names: new Map(), namespaces: new Set(), objects: new Map() };
  const walk = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      CHILD_PROCESS.test(node.moduleSpecifier.text)
    ) {
      if (node.importClause?.name) bindings.namespaces.add(node.importClause.name.text);
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        bindings.namespaces.add(named.name.text);
      } else if (named && ts.isNamedImports(named)) {
        for (const element of named.elements) {
          addBinding(bindings, element.name.text, (element.propertyName ?? element.name).text);
        }
      }
    }
    if (ts.isVariableDeclaration(node)) {
      const constant = (node.parent.flags & ts.NodeFlags.Const) !== 0;
      if (ts.isIdentifier(node.name)) {
        if (constant && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
          bindings.objects.set(node.name.text, node.initializer);
        }
        if (node.initializer && requireChildProcess(node.initializer)) {
          bindings.namespaces.add(node.name.text);
        }
      }
      if (
        ts.isObjectBindingPattern(node.name) &&
        node.initializer &&
        requireChildProcess(node.initializer)
      ) {
        for (const element of node.name.elements) {
          const local = element.name;
          if (ts.isIdentifier(local)) {
            const imported =
              element.propertyName &&
              (ts.isIdentifier(element.propertyName) ||
                ts.isStringLiteralLike(element.propertyName))
                ? element.propertyName.text
                : local.text;
            addBinding(bindings, local.text, imported);
          }
        }
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return bindings;
}

/** The spawn-family function a callee names, or null. */
function spawnerOf(expression: ts.Expression, bindings: Bindings): string | null {
  if (ts.isIdentifier(expression)) return bindings.names.get(expression.text) ?? null;
  if (!ts.isPropertyAccessExpression(expression)) return null;
  const name = expression.name.text;
  if (ts.isIdentifier(expression.expression) && expression.expression.text === 'Bun') {
    return BUN_SPAWNERS.has(name) ? `Bun.${name}` : null;
  }
  if (!SPAWNERS.has(name)) return null;
  const owner = expression.expression;
  return ts.isIdentifier(owner) && bindings.namespaces.has(owner.text) ? name : null;
}

/** The options object a call passes, reading a const local and skipping arrays and callbacks. */
function optionsOf(call: ts.CallExpression, bindings: Bindings): ts.ObjectLiteralExpression | null {
  for (let index = call.arguments.length - 1; index >= 1; index--) {
    const argument = call.arguments[index];
    if (ts.isObjectLiteralExpression(argument)) return argument;
    if (ts.isIdentifier(argument)) {
      const object = bindings.objects.get(argument.text);
      if (object) return object;
    }
  }
  return null;
}

/** Whether the options set `windowsHide: true`, following spreads of const objects. */
function hides(
  options: ts.ObjectLiteralExpression,
  bindings: Bindings,
  seen = new Set<ts.Node>()
): boolean {
  if (seen.has(options)) return false;
  seen.add(options);
  for (const property of options.properties) {
    if (ts.isPropertyAssignment(property) && nameOf(property.name) === 'windowsHide') {
      return property.initializer.kind === ts.SyntaxKind.TrueKeyword;
    }
    if (ts.isSpreadAssignment(property) && ts.isIdentifier(property.expression)) {
      const spread = bindings.objects.get(property.expression.text);
      if (spread && hides(spread, bindings, seen)) return true;
    }
  }
  return false;
}

/** Whether the call carries the exemption comment on its line, the line above, or inside it. */
function exempted(source: ts.SourceFile, call: ts.CallExpression): boolean {
  const line = source.getLineAndCharacterOfPosition(call.getStart(source)).line;
  const from = source.getPositionOfLineAndCharacter(Math.max(0, line - 1), 0);
  return EXEMPT.test(source.getFullText().slice(from, call.getEnd()));
}

export function checkSource(file: string, text: string): Violation[] {
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const bindings = readBindings(source);
  const violations: Violation[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const spawner = spawnerOf(node.expression, bindings);
      if (spawner !== null) {
        const options = optionsOf(node, bindings);
        if ((options === null || !hides(options, bindings)) && !exempted(source, node)) {
          violations.push({
            file,
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            spawner,
          });
        }
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return violations;
}

/** The checked files under `scope` (relative to `root`), or under `packages/` by default. */
export function collectFiles(root: string, scope?: readonly string[]): string[] {
  const directories = scope === undefined || scope.length === 0 ? ['packages'] : scope;
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORY.has(entry.name)) walk(path);
        continue;
      }
      const relativePath = relative(root, path).split(sep).join('/');
      if (CHECKED_FILE.test(entry.name) && !SKIPPED.test(relativePath)) files.push(path);
    }
  };
  for (const directory of directories) {
    walk(resolve(root, directory));
  }
  return files.sort();
}

if (import.meta.main) {
  const scope: string[] = [];
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--scope' && args[index + 1] !== undefined) scope.push(args[++index]);
  }
  const violations = collectFiles(REPO_ROOT, scope).flatMap(file =>
    checkSource(file, readFileSync(file, 'utf8')).map(violation => ({
      ...violation,
      file: relative(REPO_ROOT, violation.file).split(sep).join('/'),
    }))
  );
  for (const violation of violations) {
    console.error(
      `${violation.file}:${violation.line}  ${violation.spawner} starts a console program without windowsHide: true; add it, or a windows-hide-exempt: <reason> comment`
    );
  }
  if (violations.length > 0) process.exitCode = 1;
}

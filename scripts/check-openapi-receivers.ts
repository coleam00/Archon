import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const REPO_ROOT = resolve(import.meta.dir, '..');

/**
 * `.openapi()` exists on a zod schema only when the schema was built after
 * `@hono/zod-openapi` extended zod: zod v4 copies prototype methods onto each schema at
 * construction. A schema imported from another package may be built before that, depending
 * on which module the entry point loads first, and the server then dies at load with
 * "X.openapi is not a function". Such a schema is named with zod's own `.meta({ id })`,
 * which works whenever it was built. This check refuses `.openapi(` called directly on a
 * binding imported from a package; a schema derived from it in the calling module
 * (`.extend()`, `.optional()`, `z.array(...)`) is built after the extension and is fine.
 */
export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly receiver: string;
  readonly from: string;
}

/** Every local name an import clause binds: default, namespace and named. */
function boundNames(clause: ts.ImportClause): ts.Identifier[] {
  const names = clause.name ? [clause.name] : [];
  const bindings = clause.namedBindings;
  if (bindings === undefined) return names;
  if (ts.isNamespaceImport(bindings)) return [...names, bindings.name];
  return [...names, ...bindings.elements.map(element => element.name)];
}

/** Local name -> package specifier, for every binding imported from a non-relative module. */
function packageBindings(source: ts.SourceFile): Map<string, string> {
  const imported = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const from = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (from.startsWith('.') || clause === undefined) continue;
    for (const name of boundNames(clause)) imported.set(name.text, from);
  }
  return imported;
}

/** The receiver of `receiver.openapi(...)`, or undefined for any other node. */
function openapiReceiver(node: ts.Node): ts.Expression | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  return node.expression.name.text === 'openapi' ? node.expression.expression : undefined;
}

export function findImportedOpenapiReceivers(file: string, content: string): Finding[] {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const imported = packageBindings(source);
  const findings: Finding[] = [];
  const visit = (node: ts.Node): void => {
    const receiver = openapiReceiver(node);
    // `schema.openapi(...)` or `namespace.schema.openapi(...)`.
    const root =
      receiver && ts.isPropertyAccessExpression(receiver) ? receiver.expression : receiver;
    const from = root && ts.isIdentifier(root) ? imported.get(root.text) : undefined;
    if (receiver && from !== undefined) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      findings.push({ file, line: line + 1, receiver: receiver.getText(source), from });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

/** Tracked package sources still on disk that call `.openapi(` at all. */
function candidateFiles(): string[] {
  return execFileSync('git', ['ls-files', '--', 'packages/*.ts', 'packages/*.tsx'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(file => file !== '' && existsSync(resolve(REPO_ROOT, file)));
}

if (import.meta.main) {
  const findings = candidateFiles().flatMap(file => {
    const content = readFileSync(resolve(REPO_ROOT, file), 'utf8');
    return content.includes('.openapi(') ? findImportedOpenapiReceivers(file, content) : [];
  });
  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(
        `${finding.file}:${String(finding.line)}: ${finding.receiver}.openapi() on a schema imported from ${finding.from}`
      );
    }
    console.error(
      "A schema built in another package may predate @hono/zod-openapi's extension of zod. Name it with .meta({ id, description }) instead."
    );
    process.exit(1);
  }
  console.log('OpenAPI receiver check passed.');
}

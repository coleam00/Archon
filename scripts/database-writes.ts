import ts from 'typescript';
import { sourceFiles } from './source-files';
import { moduleLevelValue, type CheckedFile } from './ts-programs';

const DATABASE = 'packages/core/src/db/';
/**
 * Left out: opening a connection reaches the adapter's schema setup, so with the adapters in,
 * every read would count as a write.
 */
const ADAPTERS = `${DATABASE}adapters/`;

/** The modules whose writes `databaseWrites` finds, repository-relative. */
export function databaseFiles(root: string): string[] {
  return sourceFiles(root, DATABASE).filter(file => !file.startsWith(ADAPTERS));
}

/**
 * SQL that inserts, updates or deletes, in the capitals this repository writes SQL in, so prose
 * in a message does not count. `UPDATE` is a write unless it belongs to a row lock
 * (`FOR UPDATE`) or to a clause of another statement (`DO UPDATE`, `ON UPDATE`).
 */
const WRITE_SQL =
  /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM)\b|(?<!\b(?:FOR|FOR\s+NO\s+KEY|DO|ON)\s+)\bUPDATE\s/;

function isWriteSql(node: ts.Node): boolean {
  return (
    (ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node)) &&
    WRITE_SQL.test(node.text)
  );
}

/** The argument positions of a call whose function can only read. */
type ReadOnlyArguments = (call: ts.CallExpression) => readonly number[];

/**
 * `withTransaction(callback, { readOnly: true })`: the database itself refuses a write there
 * (PostgreSQL opens the transaction `READ ONLY`, SQLite sets `PRAGMA query_only`).
 */
const readOnlyTransaction: ReadOnlyArguments = ({ expression, arguments: [, options] }) => {
  const readOnly =
    ts.isPropertyAccessExpression(expression) &&
    expression.name.text === 'withTransaction' &&
    options !== undefined &&
    ts.isObjectLiteralExpression(options) &&
    options.properties.some(
      property =>
        ts.isPropertyAssignment(property) &&
        property.name.getText() === 'readOnly' &&
        property.initializer.kind === ts.SyntaxKind.TrueKeyword
    );
  return readOnly ? [0] : [];
};

/** Visits `node` and all below it that could write: no type position, no read-only argument. */
function visitWritable(
  node: ts.Node,
  readOnly: ReadOnlyArguments,
  visit: (node: ts.Node) => void
): void {
  if (ts.isTypeNode(node)) return;
  visit(node);
  const skipped: ts.Node[] = ts.isCallExpression(node)
    ? readOnly(node).flatMap(index => node.arguments[index] ?? [])
    : [];
  ts.forEachChild(node, child => {
    if (!skipped.includes(child)) visitWritable(child, readOnly, visit);
  });
}

/** A module-level function, class or variable, by its `module#name`. */
interface Declaration {
  id: string;
  name: string;
  node: ts.Node;
  checker: ts.TypeChecker;
}

function declarationsOf({ file, source, checker }: CheckedFile): Declaration[] {
  return source.statements
    .flatMap((statement): ts.NamedDeclaration[] =>
      ts.isVariableStatement(statement)
        ? [...statement.declarationList.declarations]
        : ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
          ? [statement]
          : []
    )
    .flatMap(node =>
      node.name && ts.isIdentifier(node.name)
        ? [{ id: `${file}#${node.name.text}`, name: node.name.text, node, checker }]
        : []
    );
}

/** The local names `source` gives to what it imports under another name. */
function renamedImports(source: ts.SourceFile): string[] {
  return source.statements.flatMap(statement => {
    const bindings = ts.isImportDeclaration(statement) && statement.importClause?.namedBindings;
    return bindings && ts.isNamedImports(bindings)
      ? bindings.elements.flatMap(element => (element.propertyName ? [element.name.text] : []))
      : [];
  });
}

/**
 * The parameters a function uses only inside a read-only transaction, by position: what a
 * caller passes there can only read.
 */
function readOnlyParameters({ node, checker }: Declaration): number[] {
  const body = ts.isVariableDeclaration(node) ? node.initializer : node;
  if (!body || !ts.isFunctionLike(body)) return [];
  return body.parameters.flatMap(({ name }, index) => {
    if (!ts.isIdentifier(name)) return [];
    const parameter = checker.getSymbolAtLocation(name);
    const uses = (readOnly: ReadOnlyArguments): number => {
      let count = 0;
      visitWritable(body, readOnly, child => {
        if (child === name || !ts.isIdentifier(child) || child.text !== name.text) return;
        if (checker.getSymbolAtLocation(child) === parameter) count++;
      });
      return count;
    };
    return uses(() => []) > 0 && uses(readOnlyTransaction) === 0 ? [index] : [];
  });
}

/**
 * The module-level functions, classes and variables of `files` that write to the database, as
 * `module#name`: one whose own text holds write SQL, or that refers to one that writes. What
 * runs in a read-only transaction counts as a read.
 */
export function databaseWrites(root: string, files: readonly CheckedFile[]): Set<string> {
  const declarations = files.flatMap(declarationsOf);
  const ids = new Set(declarations.map(({ id }) => id));
  // Resolving every identifier takes most of a minute, so only one with such a name is resolved.
  const names = new Set([
    ...declarations.map(({ name }) => name),
    ...files.flatMap(({ source }) => renamedImports(source)),
  ]);
  const referred = (checker: ts.TypeChecker, node: ts.Node): string | undefined => {
    if (!ts.isIdentifier(node) || !names.has(node.text)) return undefined;
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    const value = moduleLevelValue(root, checker, symbol);
    const id = value && `${value.module}#${value.name}`;
    return id !== undefined && ids.has(id) ? id : undefined;
  };

  const readers = new Map(
    declarations.map(declaration => [declaration.id, readOnlyParameters(declaration)])
  );
  const writes = new Set<string>();
  const referrers = new Map<string, string[]>();
  for (const { id, node, checker } of declarations) {
    const readOnly: ReadOnlyArguments = call => [
      ...readOnlyTransaction(call),
      ...(readers.get(referred(checker, call.expression) ?? '') ?? []),
    ];
    visitWritable(node, readOnly, child => {
      if (isWriteSql(child)) writes.add(id);
      const target = referred(checker, child);
      if (target !== undefined) referrers.set(target, [...(referrers.get(target) ?? []), id]);
    });
  }
  // A set visits what is added while it is walked, so this follows every chain to its end.
  for (const id of writes) for (const referrer of referrers.get(id) ?? []) writes.add(referrer);
  return writes;
}

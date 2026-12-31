import { resolve } from 'node:path';
import ts from 'typescript';
import { sourceFiles } from './source-files';
import { checkedFiles, repositoryPath, resolvedModule } from './ts-programs';

const REPO_ROOT = resolve(import.meta.dir, '..');

/** Which modules are held to the persistence boundary, by where they are. */
export interface PersistenceConsumers {
  /** Path prefixes whose non-test modules are held to the boundary; a full path names one file. */
  consumers: readonly string[];
  /** Modules under `consumers` that are not held to it, each with why. */
  exceptions: readonly { file: string; reason: string }[];
}

/**
 * Workflow-facing code that reaches persistence only through the workflow host contract. A file
 * is checked because of where it is: a new one under a prefix needs no edit here. A prefix or
 * path that matches no file fails the check, so a rename cannot silently empty it, and so does
 * an exception that no longer names a file under a prefix.
 */
export const WORKFLOW_PERSISTENCE_CONSUMERS: PersistenceConsumers = {
  consumers: [
    'packages/cli/src/adapters/',
    'packages/cli/src/commands/start',
    'packages/cli/src/commands/trigger',
    'packages/cli/src/commands/workflow',
    'packages/cli/src/utils/cli-user.ts',
    'packages/cli/src/utils/owned-run-termination.ts',
    'packages/core/src/handlers/clone.ts',
    'packages/core/src/operations/hand-off-retry.ts',
    'packages/core/src/operations/start-',
    'packages/core/src/operations/trigger-',
    // The `workflow/` folder and the `workflow-*.ts` files beside it.
    'packages/core/src/operations/workflow',
    'packages/core/src/services/codebase-checkout-resolver.ts',
    'packages/core/src/services/item-attention-watch.ts',
    'packages/core/src/services/run-attention-watch.ts',
    'packages/core/src/workflows/child-isolation-resolver.ts',
    'packages/core/src/workflows/continuation-',
    'packages/core/src/workflows/headless-platform.ts',
    'packages/core/src/workflows/resource-start-host.ts',
    'packages/core/src/workflows/retry-start.ts',
    'packages/core/src/workflows/source-plugins.ts',
    'packages/server/src/services/resource-start-hosting.ts',
  ],
  exceptions: [],
};

/** The package directories that hold `consumers`, such as `packages/cli`. */
function packageDirectories(consumers: readonly string[]): string[] {
  return [...new Set(consumers.map(prefix => prefix.split('/').slice(0, 2).join('/')))];
}

/** The files `table` holds to the boundary. Throws on an entry that selects or excepts nothing. */
export function persistenceConsumerFiles(root: string, table: PersistenceConsumers): string[] {
  const sources = packageDirectories(table.consumers).flatMap(directory =>
    sourceFiles(root, `${directory}/src/`)
  );
  const selected = new Set<string>();
  for (const prefix of table.consumers) {
    const matches = sources.filter(file => file.startsWith(prefix));
    if (matches.length === 0) {
      throw new Error(`WORKFLOW_PERSISTENCE_CONSUMERS: no file matches consumer ${prefix}`);
    }
    for (const file of matches) selected.add(file);
  }
  for (const { file } of table.exceptions) {
    if (!selected.delete(file)) {
      throw new Error(
        `WORKFLOW_PERSISTENCE_CONSUMERS: exception ${file} is gone, listed twice or under no consumer prefix`
      );
    }
  }
  return [...selected];
}

/** The modules that compose the SQL-backed store and host; the operator surface check reads it too. */
export const SQL_COMPOSITION: ReadonlySet<string> = new Set([
  'packages/core/src/workflows/sql-host.ts',
  'packages/core/src/workflows/store-adapter.ts',
  'packages/core/src/handlers/sql-registration.ts',
]);

/**
 * `@archon/core` and `@archon/core/workflows` re-export SQL-backed operations next to the
 * contract, so a consumer takes no runtime import from them even of a symbol that is safe.
 */
const CORE_BARRELS = new Set([
  'packages/core/src/index.ts',
  'packages/core/src/workflows/index.ts',
]);

/**
 * The packages whose files can change this check's result: the consumers' packages, and core,
 * which holds the persistence and barrels they must not reach. `check:changed` skips the check
 * when none of them is in its scope.
 */
export const PERSISTENCE_PACKAGE_DIRECTORIES: readonly string[] = [
  ...new Set(['packages/core', ...packageDirectories(WORKFLOW_PERSISTENCE_CONSUMERS.consumers)]),
];

function isPersistence(path: string): boolean {
  return path.startsWith('packages/core/src/db/') || SQL_COMPOSITION.has(path);
}

/** `names` is `[]` for an import of inline types only, which Bun erases; `import {}` loads. */
function bannedModule(path: string, names?: readonly ts.Node[]): string | undefined {
  if (isPersistence(path)) return 'SQL persistence';
  return CORE_BARRELS.has(path) && names?.length !== 0 ? 'Core barrel' : undefined;
}

/**
 * Returns one `file:line:column message` entry per runtime import, re-export, dynamic
 * `import()` or `require()` in `consumers` that reaches persistence or a core barrel. The
 * type checker follows aliases and barrel re-exports, so a persistence symbol re-exported
 * through `@archon/core` is caught. Type-only imports are allowed. Each consumer is
 * resolved with the tsconfig that owns it, the same resolution type-check uses.
 */
export function findPersistenceImports(root: string, consumers: readonly string[]): string[] {
  const pathOf = (file: string): string => repositoryPath(root, file);
  const violations: string[] = [];
  for (const checked of checkedFiles(
    root,
    consumers,
    file => `Workflow persistence consumer does not exist: ${file}`
  )) {
    const { source, checker } = checked;
    const reachesPersistence = (symbol: ts.Symbol, visited = new Set<ts.Symbol>()): boolean => {
      if (visited.has(symbol)) return false;
      visited.add(symbol);
      if (symbol.flags & ts.SymbolFlags.Alias) {
        return reachesPersistence(checker.getAliasedSymbol(symbol), visited);
      }
      if (
        symbol.declarations?.some(declaration =>
          isPersistence(pathOf(declaration.getSourceFile().fileName))
        )
      ) {
        return true;
      }
      return (
        symbol.exports !== undefined &&
        [...symbol.exports.values()].some(item => reachesPersistence(item, visited))
      );
    };
    const report = (node: ts.Node, specifier: string, what = 'SQL persistence'): void => {
      const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
      violations.push(
        `${checked.file}:${line + 1}:${character + 1} ${what} import from '${specifier}'; use the workflow host contract.`
      );
    };
    const checkModule = (specifier: ts.StringLiteralLike, names?: ts.Node[]): void => {
      const target = resolvedModule(root, checked, specifier.text);
      const banned = target && bannedModule(target, names);
      if (banned) return report(specifier, specifier.text, banned);
      for (const node of names ?? [specifier]) {
        const symbol = checker.getSymbolAtLocation(node);
        if (symbol && reachesPersistence(symbol)) report(node, specifier.text);
      }
    };
    const checkImport = (
      clause: ts.ImportClause | undefined,
      specifier: ts.StringLiteral
    ): void => {
      if (clause?.isTypeOnly) return;
      const bindings = clause?.namedBindings;
      const named = bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
      const names: ts.Node[] = named.filter(item => !item.isTypeOnly).map(item => item.name);
      if (clause?.name) names.push(clause.name);
      if (bindings && ts.isNamespaceImport(bindings)) names.push(bindings.name);
      return checkModule(specifier, names.length + named.length ? names : undefined);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        return checkImport(node.importClause, node.moduleSpecifier);
      }
      if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        !node.isTypeOnly
      ) {
        return checkModule(node.moduleSpecifier);
      }
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        const [argument] = node.arguments;
        if (argument && ts.isStringLiteralLike(argument)) checkModule(argument);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

if (import.meta.main) {
  const violations = findPersistenceImports(
    REPO_ROOT,
    persistenceConsumerFiles(REPO_ROOT, WORKFLOW_PERSISTENCE_CONSUMERS)
  );
  if (violations.length > 0) {
    console.error(
      ['Workflow persistence boundary violated:', ...violations.map(item => `  ${item}`)].join('\n')
    );
    process.exitCode = 1;
  } else {
    console.log('Workflow persistence check passed.');
  }
}

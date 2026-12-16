import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { operatorDeclarations } from '../packages/core/src/operations/operator-declarations';
import { SQL_COMPOSITION } from './check-workflow-persistence';
import { operatorSurfacePaths, type OperatorSurfacePath } from './operator-surface-paths';
import { checkedFiles, repositoryPath, resolvedModule, type CheckedFile } from './ts-programs';

/**
 * `bun run lint`: the surfaces reach an operator operation only through the operator table.
 *
 * - A CLI command, server route, the chat host or a chat tool may not import a module the
 *   table takes its entries from (`TABLE`'s value imports: the handler modules), at runtime.
 * - Each surface's reader modules (`READER_SURFACES`) hold the store as a reader: they may not
 *   import what builds that surface's full store, nor reach a function its named writers wrap
 *   other than through them. A surface's engine-host modules, which run the engine in-process
 *   or are the table's own path, keep the full store and are exempt.
 * - The Web client may not call a non-GET API route the table does not generate.
 *
 * What remains is on one closed list, `operator-surface-paths.ts`, each with its reason. A path
 * with no entry fails, and so does an entry whose path is gone, so the list only shrinks.
 * `--tracker` (CI) also fails when a leftover's issue is closed, or cannot be read.
 *
 * Everything is derived from the code's imports, types and declarations: the protected modules
 * from the table's own imports, the operations from its entries' types, the table's routes from
 * `operatorDeclarations`, each surface's writers from its writers exports' properties and the
 * values they reference.
 */

const ROOT = resolve(import.meta.dir, '..');
const TABLE = 'packages/core/src/operations/operator-operations.ts';
const TRACKER_REPO = 'coleam00/Archon';

/** Where the table's surfaces live: the CLI, the server (routes, chat host, Web hosting) and the chat tools. */
const SURFACE_DIRECTORIES = [
  'packages/cli/src/',
  'packages/server/src/',
  'packages/core/src/orchestrator/',
];
const WEB_DIRECTORY = 'packages/web/src/';
const WEB_CALLS = new Set(['requestJson', 'buildApiUrl']);

export type SurfaceName = 'server' | 'cli' | 'chat';

/** A writers export: `export` of `file`. */
export interface WritersExport {
  file: string;
  export: string;
}

/** A surface whose modules hold the store as a reader, and how they get what they may not build. */
export interface ReaderSurface {
  surface: SurfaceName;
  /** Path prefixes whose non-test modules hold the store as a reader. */
  readers: readonly string[];
  /**
   * Modules under `readers` that keep the full host: the engine running in-process, or the
   * table's own path. Exempt from the store and writer rules; the handler rule still applies.
   */
  engineHost: readonly string[];
  /**
   * The modules and exports that hold this surface's named writers, each an object or a
   * function returning one. Keys are unique across a surface's exports.
   */
  writers: readonly WritersExport[];
  /** Modules a reader module may not import at runtime: what builds the full store. */
  fullStore: ReadonlySet<string>;
  /** Where a reader module gets the store and the table instead, for the failure message. */
  instead: string;
}

const FILE_HOST = 'packages/core/src/workflows/file-host.ts';
const CLI_WORKFLOW_HOST = 'packages/cli/src/utils/workflow-host.ts';

/** Each surface's reader modules, engine host, writers and full-store builders. */
export const READER_SURFACES: readonly ReaderSurface[] = [
  {
    surface: 'server',
    readers: ['packages/server/src/routes/', 'packages/server/src/adapters/web'],
    engineHost: [],
    writers: [{ file: 'packages/server/src/services/route-writers.ts', export: 'routeWriters' }],
    // The server's operator deps: the full store, for the table's handlers only.
    fullStore: new Set([...SQL_COMPOSITION, 'packages/server/src/services/operator-deps.ts']),
    instead:
      "take the readers from services/route-stores.ts and the operator table's routes from services/operator-routes.ts",
  },
  {
    surface: 'cli',
    readers: ['packages/cli/src/'],
    engineHost: [
      // The full host and what hands it out: its builder, the command host and the writers.
      CLI_WORKFLOW_HOST,
      'packages/cli/src/utils/command-host.ts',
      'packages/cli/src/utils/install-hosts.ts',
      'packages/cli/src/utils/spawn-admitted.ts',
      'packages/cli/src/utils/owned-run-lease.ts',
      'packages/cli/src/utils/owned-run-termination.ts',
      // The table's CLI path and its deps, as the server's operator deps and routes.
      'packages/cli/src/commands/operator-operations.ts',
      // The engine running in-process: run start, execution and ownership, detached runs,
      // continuations, waits, triggers and wake passes.
      'packages/cli/src/commands/workflow-run-launch.ts',
      'packages/cli/src/commands/workflow-run-definitions.ts',
      'packages/cli/src/commands/workflow-native-auth.ts',
      'packages/cli/src/commands/workflow-run-execution.ts',
      'packages/cli/src/commands/workflow-run-admission.ts',
      'packages/cli/src/commands/workflow-run-owned.ts',
      'packages/cli/src/commands/workflow-run-config.ts',
      'packages/cli/src/commands/workflow-detach.ts',
      'packages/cli/src/commands/workflow-control.ts',
      'packages/cli/src/commands/workflow-continuations.ts',
      'packages/cli/src/commands/workflow-wait-continuation.ts',
      'packages/cli/src/commands/workflow-isolation.ts',
      'packages/cli/src/commands/trigger.ts',
      'packages/cli/src/commands/trigger-receipt.ts',
      // `trigger check` loads the wake's source plugins, which take the engine's receipt writes.
      'packages/cli/src/commands/trigger-check.ts',
      'packages/cli/src/commands/wake-observation.ts',
      'packages/cli/src/commands/wake-retention.ts',
      // The scheduled home backup: the engine on a schedule the operator set up once.
      'packages/cli/src/commands/home-backup-job.ts',
    ],
    writers: [
      { file: 'packages/cli/src/utils/cli-writers.ts', export: 'cliWriters' },
      { file: 'packages/cli/src/utils/cli-host-writers.ts', export: 'cliHostWriters' },
    ],
    fullStore: new Set([...SQL_COMPOSITION, FILE_HOST, CLI_WORKFLOW_HOST]),
    instead: 'take the command host from utils/command-host.ts (createCliCommandHost)',
  },
  {
    surface: 'chat',
    readers: ['packages/core/src/orchestrator/'],
    engineHost: [],
    writers: [{ file: 'packages/core/src/orchestrator/chat-writers.ts', export: 'chatWriters' }],
    fullStore: new Set([...SQL_COMPOSITION, FILE_HOST]),
    instead: 'read through the db readers and write through chatWriters',
  },
];

/** Tests, fixtures and type tests: they exercise a surface, they are not one. */
function isTestSource(file: string): boolean {
  return (
    /\.(?:test|spec|conformance|type-test|fixture)\.tsx?$/.test(file) ||
    /\/(?:test|test-support|__tests__|fixtures)\//.test(file)
  );
}

export interface SurfaceLayout {
  table: string;
  /** Every file checked for handler-module imports. */
  surfaces: readonly string[];
  /** The surfaces whose reader modules are also checked for full-store builders and wrapped writes. */
  readerSurfaces: readonly ReaderSurface[];
}

/** The reader surface `file` is a reader module of, if any. */
function readerSurfaceOf(
  file: string,
  readerSurfaces: readonly ReaderSurface[]
): ReaderSurface | undefined {
  return readerSurfaces.find(
    surface =>
      surface.readers.some(prefix => file.startsWith(prefix)) &&
      !surface.engineHost.includes(file) &&
      !surface.writers.some(writers => writers.file === file)
  );
}

/** A place a surface reaches around the table. */
export interface SurfaceSite {
  file: string;
  at: string;
  /** The module the reached value is declared in, or the module loaded. */
  module: string;
  rule: 'handler' | 'store' | 'writer';
  /** For `store` and `writer`: the reader surface the file belongs to. */
  surface?: ReaderSurface;
  /** For `writer`: the writers that wrap the reached value, as `export.key`. */
  writers?: readonly string[];
}

/** A named writer: a key of one of a surface's writers exports. */
export interface SurfaceWriter {
  surface: ReaderSurface;
  writers: WritersExport;
  name: string;
}

function lineOf(source: ts.SourceFile, node: ts.Node, file: string): string {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return `${file}:${line + 1}:${character + 1}`;
}

/** A module's own top-level declaration, not a member, a parameter or the module itself. */
function isModuleLevel(declaration: ts.Declaration): boolean {
  const statement = ts.isVariableDeclaration(declaration) ? declaration.parent.parent : declaration;
  return !ts.isSourceFile(statement) && ts.isSourceFile(statement.parent);
}

/** A runtime value a file reaches, with the file it is declared in; `*` for a whole module. */
interface Reached {
  node: ts.Node;
  module: string;
  name: string;
}

type Reacher = ReturnType<typeof reacher>;

/** Records into `reached` what a symbol or module specifier in `checked` reaches. */
function reacher(root: string, checked: CheckedFile, reached: Reached[]) {
  const { checker, file } = checked;
  return {
    checker,
    /** The module-level value `symbol` resolves to, when another repository file declares it. */
    symbol(node: ts.Node, symbol: ts.Symbol | undefined): void {
      const target =
        symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      const declaration = target && target.flags & ts.SymbolFlags.Value && target.declarations?.[0];
      if (!target || !declaration || !isModuleLevel(declaration)) return;
      const module = repositoryPath(root, declaration.getSourceFile().fileName);
      if (module !== file && module.startsWith('packages/'))
        reached.push({ node, module, name: target.name });
    },
    /** A module loaded whole. */
    module(specifier: ts.Expression | undefined): void {
      if (!specifier || !ts.isStringLiteralLike(specifier)) return;
      const module = resolvedModule(root, checked, specifier.text);
      if (module?.startsWith('packages/')) reached.push({ node: specifier, module, name: '*' });
    },
    /** Each named value an import or re-export takes, unless it takes it as a type. */
    named(elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[]): void {
      for (const element of elements) {
        if (element.isTypeOnly) continue;
        const symbol = ts.isExportSpecifier(element)
          ? checker.getExportSpecifierLocalTargetSymbol(element)
          : checker.getSymbolAtLocation(element.name);
        this.symbol(element.name, symbol);
      }
    },
  };
}

function isDynamicImport(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
  );
}

function reachImport(reach: Reacher, node: ts.ImportDeclaration): void {
  const clause = node.importClause;
  if (clause?.isTypeOnly) return;
  const bindings = clause?.namedBindings;
  if (!clause || (bindings && ts.isNamespaceImport(bindings))) reach.module(node.moduleSpecifier);
  if (clause?.name) reach.symbol(clause.name, reach.checker.getSymbolAtLocation(clause.name));
  if (bindings && ts.isNamedImports(bindings)) reach.named(bindings.elements);
}

function reachExport(reach: Reacher, node: ts.ExportDeclaration): void {
  if (node.isTypeOnly || !node.moduleSpecifier) return;
  const clause = node.exportClause;
  if (clause && ts.isNamedExports(clause)) reach.named(clause.elements);
  else reach.module(node.moduleSpecifier);
}

/** `ns.x` on a namespace import reads export `x`. */
function reachNamespaceRead(reach: Reacher, node: ts.PropertyAccessExpression): void {
  if (!ts.isIdentifier(node.expression)) return;
  const namespace = reach.checker.getSymbolAtLocation(node.expression);
  if (namespace?.declarations?.some(ts.isNamespaceImport))
    reach.symbol(node.name, reach.checker.getSymbolAtLocation(node.name));
}

/** `const { x } = await import(m)` reads export `x`, which no identifier names. */
function reachDestructuredImport(reach: Reacher, node: ts.VariableDeclaration): void {
  const { initializer } = node;
  const call =
    initializer && ts.isAwaitExpression(initializer) ? initializer.expression : initializer;
  if (!ts.isObjectBindingPattern(node.name) || !call || !isDynamicImport(call)) return;
  const loaded = reach.checker.getTypeAtLocation(call);
  const module = reach.checker.getAwaitedType(loaded) ?? loaded;
  for (const element of node.name.elements) {
    const key = element.propertyName ?? element.name;
    if (ts.isIdentifier(key)) reach.symbol(key, module.getProperty(key.text));
  }
}

/**
 * What `checked` loads at runtime: every value it imports by name (`import { x }`, a default
 * import, `export { x } from`), each through barrels to the module that declares it; every
 * module it loads whole (a side-effect, namespace or dynamic import, `require`, `export *`); the
 * values it reads off a namespace import (`ns.x`); and the exports it destructures from a dynamic
 * import. Type-only imports and type positions are erased, so they reach nothing.
 */
function reachedValues(root: string, checked: CheckedFile): Reached[] {
  const reached: Reached[] = [];
  const reach = reacher(root, checked, reached);
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isImportDeclaration(node)) return reachImport(reach, node);
    if (ts.isExportDeclaration(node)) return reachExport(reach, node);
    if (isDynamicImport(node)) reach.module(node.arguments[0]);
    else if (ts.isPropertyAccessExpression(node)) reachNamespaceRead(reach, node);
    else if (ts.isVariableDeclaration(node)) reachDestructuredImport(reach, node);
    ts.forEachChild(node, visit);
  };
  visit(checked.source);
  return reached;
}

/** Every value `node` refers to outside type positions, resolved to the module declaring it. */
function referencedValues(root: string, checked: CheckedFile, node: ts.Node): Reached[] {
  const reached: Reached[] = [];
  const reach = reacher(root, checked, reached);
  const visit = (child: ts.Node): void => {
    if (ts.isTypeNode(child)) return;
    if (ts.isIdentifier(child)) reach.symbol(child, checked.checker.getSymbolAtLocation(child));
    ts.forEachChild(child, visit);
  };
  visit(node);
  return reached;
}

/** The modules the table takes its entries from, each with the operations it contributes. */
export function protectedModules(root: string, table: CheckedFile): Map<string, string[]> {
  const modules = new Map<string, string[]>();
  for (const statement of table.source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const module = resolvedModule(
      root,
      table,
      (statement.moduleSpecifier as ts.StringLiteral).text
    );
    if (module === undefined) continue;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const operations = table.checker
        .getTypeAtLocation(element.name)
        .getProperties()
        .map(property => property.name);
      modules.set(module, [...(modules.get(module) ?? []), ...operations]);
    }
  }
  return modules;
}

/** The object a writers export is, or returns: its initializer, or the object its function returns. */
function writersObject(writers: CheckedFile, name: string): ts.ObjectLiteralExpression | undefined {
  const declaration = writers.source.statements
    .flatMap((statement): (ts.VariableDeclaration | ts.FunctionDeclaration)[] =>
      ts.isVariableStatement(statement)
        ? [...statement.declarationList.declarations]
        : ts.isFunctionDeclaration(statement)
          ? [statement]
          : []
    )
    .find(item => item.name !== undefined && ts.isIdentifier(item.name) && item.name.text === name);
  if (!declaration) return undefined;
  return returnedObject(
    ts.isFunctionDeclaration(declaration) ? declaration.body : declaration.initializer
  );
}

function returnedObject(node: ts.Node | undefined): ts.ObjectLiteralExpression | undefined {
  if (!node || ts.isObjectLiteralExpression(node)) return node;
  if (ts.isParenthesizedExpression(node)) return returnedObject(node.expression);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return returnedObject(node.body);
  if (ts.isBlock(node))
    return returnedObject(node.statements.find(ts.isReturnStatement)?.expression);
  return undefined;
}

/**
 * The writer keys, and for each module-level value a writer reaches, the keys of the writers
 * that reach it. A writer that closes over a parameter (the CLI's host) wraps no module-level
 * value: the reader type its callers hold guards that write.
 */
export function writerExports(
  root: string,
  writers: CheckedFile,
  name: string
): { keys: string[]; wrapped: Map<string, string[]> } {
  const object = writersObject(writers, name);
  if (!object)
    throw new Error(
      `${writers.file} does not declare ${name} as an object or a function returning one`
    );
  const keys: string[] = [];
  const wrapped = new Map<string, string[]>();
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name))
      throw new Error(`${writers.file}: each writer must be a named property`);
    const key = property.name.text;
    keys.push(key);
    for (const value of referencedValues(root, writers, property.initializer)) {
      const id = `${value.module}#${value.name}`;
      wrapped.set(id, [...new Set([...(wrapped.get(id) ?? []), key])]);
    }
  }
  return { keys, wrapped };
}

interface SurfaceRules {
  operations: Map<string, string[]>;
  /** Per reader surface, the module-level values its writers wrap. */
  wrapped: Map<ReaderSurface, Map<string, string[]>>;
}

/** The rule `value` breaks in a file: a handler module, then for a reader module of `surface` a full-store builder, then a wrapped write. */
function ruleBroken(
  value: Reached,
  surface: ReaderSurface | undefined,
  rules: SurfaceRules
): Pick<SurfaceSite, 'rule' | 'writers' | 'surface'> | undefined {
  if (rules.operations.has(value.module)) return { rule: 'handler' };
  if (!surface) return undefined;
  if (surface.fullStore.has(value.module)) return { rule: 'store', surface };
  const writers = rules.wrapped.get(surface)?.get(`${value.module}#${value.name}`);
  return writers ? { rule: 'writer', writers, surface } : undefined;
}

/** Fails on an engine-host entry whose file is gone, as a gone list entry fails. */
function assertEngineHostsExist(layout: SurfaceLayout): void {
  for (const surface of layout.readerSurfaces)
    for (const file of surface.engineHost.filter(item => !layout.surfaces.includes(item)))
      throw new Error(
        `The ${surface.surface} surface lists engine host ${file}, which no longer exists; remove it from READER_SURFACES.`
      );
}

/** Each surface's named writers, and per surface the values they wrap, as `export.key`. */
function surfaceWriters(
  root: string,
  layout: SurfaceLayout,
  loaded: (file: string) => CheckedFile
): { writers: SurfaceWriter[]; wrapped: SurfaceRules['wrapped'] } {
  const writers: SurfaceWriter[] = [];
  const wrapped: SurfaceRules['wrapped'] = new Map();
  for (const surface of layout.readerSurfaces) {
    const here = new Map<string, string[]>();
    for (const exported of surface.writers) {
      const found = writerExports(root, loaded(exported.file), exported.export);
      for (const name of found.keys) {
        if (writers.some(writer => writer.surface === surface && writer.name === name))
          throw new Error(`The ${surface.surface} surface has two writers named ${name}`);
        writers.push({ surface, writers: exported, name });
      }
      for (const [id, names] of found.wrapped)
        here.set(id, [...(here.get(id) ?? []), ...names.map(name => `${exported.export}.${name}`)]);
    }
    wrapped.set(surface, here);
  }
  return { writers, wrapped };
}

/** Every place a surface reaches around the table, one per file, module and rule; and every named writer. */
export function findSurfaceSites(
  root: string,
  layout: SurfaceLayout
): { sites: SurfaceSite[]; operations: Map<string, string[]>; writers: SurfaceWriter[] } {
  assertEngineHostsExist(layout);
  const writerFiles = layout.readerSurfaces.flatMap(surface =>
    surface.writers.map(writers => writers.file)
  );
  const checked = checkedFiles(
    root,
    [...new Set([layout.table, ...writerFiles, ...layout.surfaces])],
    file => `Operator surface file does not exist: ${file}`
  );
  const loaded = (file: string): CheckedFile => {
    const found = checked.find(item => item.file === file);
    if (!found) throw new Error(`${file} did not load`);
    return found;
  };
  const operations = protectedModules(root, loaded(layout.table));
  const { writers, wrapped } = surfaceWriters(root, layout, loaded);
  const rules: SurfaceRules = { operations, wrapped };
  const sites = new Map<string, SurfaceSite>();
  for (const file of layout.surfaces) {
    const checkedFile = loaded(file);
    const surface = readerSurfaceOf(file, layout.readerSurfaces);
    for (const value of reachedValues(root, checkedFile)) {
      const broken = ruleBroken(value, surface, rules);
      const id = broken && `${file}#${value.module}#${broken.rule}`;
      if (!broken || !id || sites.has(id)) continue;
      const at = lineOf(checkedFile.source, value.node, file);
      sites.set(id, { file, at, module: value.module, ...broken });
    }
  }
  return { sites: [...sites.values()], operations, writers };
}

/** A non-GET call the Web client makes, or a call whose route it does not spell out. */
export interface WebCall {
  at: string;
  method?: string;
  path?: string;
}

/** Every `requestJson` and `buildApiUrl` call in `files`, by its literal route and method. */
export function findWebCalls(root: string, files: readonly string[]): WebCall[] {
  const calls: WebCall[] = [];
  for (const file of files) {
    const text = readFileSync(resolve(root, file), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        WEB_CALLS.has(node.expression.text)
      ) {
        const [path, method] = node.arguments;
        const at = lineOf(source, node, file);
        if (path && method && ts.isStringLiteralLike(path) && ts.isStringLiteralLike(method))
          calls.push({ at, method: method.text, path: path.text });
        else calls.push({ at });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return calls;
}

/** `method path` for every route the table generates. */
export function tableRoutes(): Set<string> {
  return new Set(
    Object.values(operatorDeclarations).flatMap(declaration =>
      'http' in declaration && declaration.http
        ? [`${declaration.http.method} ${declaration.http.path}`]
        : []
    )
  );
}

function describeSite(site: SurfaceSite, operations: Map<string, string[]>): string {
  switch (site.rule) {
    case 'handler':
      return `${site.at} imports ${site.module}, which holds operator operations (${(operations.get(site.module) ?? []).join(', ')}); go through operatorOperations.`;
    case 'store':
      return `${site.at} imports ${site.module}, which builds the full store; ${site.surface?.instead}.`;
    case 'writer':
      return `${site.at} reaches a write in ${site.module} directly; use ${(site.writers ?? []).join(' or ')}.`;
  }
}

function keyOf(path: OperatorSurfacePath): string {
  switch (path.kind) {
    case 'import':
      return `import ${path.file} ${path.module}`;
    case 'writer':
      return `writer ${path.surface} ${path.name}`;
    case 'web':
      return `web ${path.method} ${path.path}`;
  }
}

/** Each path around the table that exists, by its list key, with what to say when it is unlisted. */
function existingPaths(input: {
  sites: readonly SurfaceSite[];
  operations: Map<string, string[]>;
  writers: readonly SurfaceWriter[];
  webCalls: readonly WebCall[];
  tableRoutes: ReadonlySet<string>;
}): { found: Map<string, string>; unreadable: string[] } {
  const found = new Map<string, string>();
  for (const site of input.sites)
    found.set(`import ${site.file} ${site.module}`, describeSite(site, input.operations));
  for (const { surface, writers, name } of input.writers)
    found.set(
      `writer ${surface.surface} ${name}`,
      `${writers.file}: ${writers.export}.${name} has no entry, with its reason, on operator-surface-paths.ts.`
    );
  const unreadable: string[] = [];
  for (const call of input.webCalls) {
    if (call.method === undefined || call.path === undefined) {
      unreadable.push(
        `${call.at} calls the API with a route or method that is not a literal; spell both out so the check can read them.`
      );
    } else if (call.method !== 'get' && !input.tableRoutes.has(`${call.method} ${call.path}`)) {
      found.set(
        `web ${call.method} ${call.path}`,
        `${call.at} calls ${call.method.toUpperCase()} ${call.path}, which the operator table does not generate; go through an operation's route, or add the route, with its reason, to operator-surface-paths.ts.`
      );
    }
  }
  return { found, unreadable };
}

/**
 * The offline rules: every site, writer and Web call outside the table is on `paths`, and every
 * entry on `paths` names one that still exists.
 */
export function checkPaths(
  input: Parameters<typeof existingPaths>[0] & { paths: readonly OperatorSurfacePath[] }
): string[] {
  const { found, unreadable } = existingPaths(input);
  const listed = input.paths.map(keyOf);
  const duplicates = listed.filter((key, index) => listed.indexOf(key) !== index);
  return [
    ...unreadable,
    ...duplicates.map(key => `operator-surface-paths.ts lists ${key} twice.`),
    ...[...found].filter(([key]) => !listed.includes(key)).map(([, problem]) => problem),
    ...listed
      .filter(key => !found.has(key))
      .map(
        key => `operator-surface-paths.ts lists ${key}, which no longer exists; remove the entry.`
      ),
  ];
}

/** What `gh` answered: its exit status and output. */
export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (args: readonly string[]) => CommandResult;

const runGh: CommandRunner = args => {
  const result = spawnSync('gh', [...args], { encoding: 'utf8', timeout: 30000 });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
};

/** The issue's state as `gh` reports it, or why it could not be read. */
function issueState(issue: number, run: CommandRunner): { state: string } | { unread: string } {
  const result = run(['issue', 'view', String(issue), '--repo', TRACKER_REPO, '--json', 'state']);
  const unread = result.error?.message ?? (result.stderr.trim() || `gh exited ${result.status}`);
  if (result.status !== 0) return { unread };
  try {
    const { state } = JSON.parse(result.stdout) as { state?: unknown };
    return typeof state === 'string' ? { state } : { unread: `no state in ${result.stdout}` };
  } catch {
    return { unread: `unreadable answer: ${result.stdout}` };
  }
}

/**
 * The tracker rule: every leftover's issue is still open. A leftover's site exists (the offline
 * rules see to that), so a closed issue means the site outlived the item meant to remove it. An
 * issue it cannot read fails too: this step never passes on what it did not check.
 */
export function checkTracker(
  paths: readonly OperatorSurfacePath[],
  run: CommandRunner = runGh
): string[] {
  const leftovers = paths.flatMap(path =>
    'leftover' in path.reason ? [path.reason.leftover] : []
  );
  return [...new Set(leftovers)].flatMap(issue => {
    const count = leftovers.filter(item => item === issue).length;
    const entries = `${count} leftover entr${count === 1 ? 'y' : 'ies'}`;
    const read = issueState(issue, run);
    if ('unread' in read)
      return [`Could not read whether issue #${issue} (${entries}) is open: ${read.unread}`];
    if (read.state === 'OPEN') return [];
    return [
      `Issue #${issue} is ${read.state.toLowerCase()}, but its ${entries} are still on operator-surface-paths.ts and the sites still exist: finish removing them, or name the open item that will.`,
    ];
  });
}

/** The repository's own layout: every non-test source under the surface directories. */
export function repositoryLayout(root: string): { layout: SurfaceLayout; web: string[] } {
  const sources = (directory: string): string[] =>
    [...new Bun.Glob('**/*.{ts,tsx}').scanSync({ cwd: resolve(root, directory) })]
      .map(file => `${directory}${file.replaceAll('\\', '/')}`)
      .filter(file => !file.endsWith('.d.ts') && !isTestSource(file))
      .sort();
  const surfaces = SURFACE_DIRECTORIES.flatMap(sources);
  return {
    layout: { table: TABLE, surfaces, readerSurfaces: READER_SURFACES },
    web: sources(WEB_DIRECTORY),
  };
}

if (import.meta.main) {
  const { layout, web } = repositoryLayout(ROOT);
  const { sites, operations, writers } = findSurfaceSites(ROOT, layout);
  const problems = checkPaths({
    sites,
    operations,
    writers,
    webCalls: findWebCalls(ROOT, web),
    tableRoutes: tableRoutes(),
    paths: operatorSurfacePaths,
  });
  if (process.argv.includes('--tracker')) problems.push(...checkTracker(operatorSurfacePaths));
  if (problems.length > 0) {
    console.error(
      [
        'Operator surface check failed. Surfaces reach operator operations only through the operator table (CONTRIBUTING.md, "Operator surface check"):',
        ...problems.map(problem => `  ${problem}`),
      ].join('\n')
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Operator surface check passed: ${operatorSurfacePaths.length} listed paths${process.argv.includes('--tracker') ? ', every leftover issue open' : ''}.`
    );
  }
}

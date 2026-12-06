import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { gitOutput } from './check-test-cleanup-drift';
import { CONFORMANCE, SDK_TYPE_EXCEPTIONS, type SdkTypeException } from './sdk-type-exceptions';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SDK_PACKAGES = [
  '@anthropic-ai/claude-agent-sdk',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-coding-agent',
];

export type SdkTypeNames = ReadonlyMap<string, readonly string[]>;

function typeTargets(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, target]) =>
    key === 'types' && typeof target === 'string' ? [target] : typeTargets(target)
  );
}

function sdkDeclarationPaths(root: string, sdk: string): string[] {
  const directory = [
    join(root, 'packages/providers/node_modules', sdk),
    join(root, 'node_modules', sdk),
  ].find(path => existsSync(join(path, 'package.json')));
  if (directory === undefined)
    throw new Error(`Missing installed SDK ${sdk}; run bun install --frozen-lockfile`);
  const manifest: { exports?: unknown; types?: unknown } = JSON.parse(
    readFileSync(join(directory, 'package.json'), 'utf8')
  );
  const targets = typeTargets(manifest.exports);
  if (typeof manifest.types === 'string') targets.push(manifest.types);
  const paths = targets.flatMap(target =>
    target.includes('*')
      ? [...new Bun.Glob(target).scanSync({ cwd: directory, absolute: true })]
      : [join(directory, target)]
  );
  if (paths.length === 0) throw new Error(`No type declarations found for ${sdk}`);
  return paths;
}

function sdkDeclarationOwners(root: string): Map<string, string[]> {
  const entries = new Map<string, string[]>();
  for (const sdk of SDK_PACKAGES) {
    for (const path of new Set(sdkDeclarationPaths(root, sdk))) {
      if (!existsSync(path)) throw new Error(`Missing SDK type declaration: ${path}`);
      entries.set(path, [...(entries.get(path) ?? []), sdk]);
    }
  }
  return entries;
}

function exportedTypeNames(program: ts.Program, path: string): string[] {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(path);
  const module = source === undefined ? undefined : checker.getSymbolAtLocation(source);
  if (module === undefined) throw new Error(`Cannot read SDK exports: ${path}`);
  const names: string[] = [];
  for (const exported of checker.getExportsOfModule(module)) {
    const symbol =
      exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    if (symbol.flags & ts.SymbolFlags.Type) names.push(exported.name);
  }
  return names;
}

export function installedSdkTypes(root = REPO_ROOT): SdkTypeNames {
  const entries = sdkDeclarationOwners(root);
  const program = ts.createProgram([...entries.keys()], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    noEmit: true,
  });
  const names = new Map<string, string[]>();
  for (const [path, sdks] of entries) {
    for (const name of exportedTypeNames(program, path)) {
      names.set(name, [...new Set([...(names.get(name) ?? []), ...sdks])]);
    }
  }
  return names;
}

export function isCheckedSource(file: string): boolean {
  // Codex ships a CLI, not importable SDK declarations. Its generated app-server protocol is
  // owned by generate:codex-protocol and intentionally excluded along with the provider package.
  return /\.(?:[cm]?ts|tsx)$/.test(file) && !file.startsWith('packages/providers/');
}

export function checkSources(
  sources: ReadonlyMap<string, string>,
  sdkTypes: SdkTypeNames,
  ledger: readonly SdkTypeException[] = SDK_TYPE_EXCEPTIONS
): string[] {
  const failures: string[] = [];
  const collisions = new Map<string, number>();
  for (const [file, text] of sources) {
    if (!isCheckedSource(file)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if (
        (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
        sdkTypes.has(node.name.text)
      ) {
        const name = node.name.text;
        const key = `${file}:${name}`;
        const line = source.getLineAndCharacterOfPosition(node.name.getStart(source)).line + 1;
        collisions.set(key, (collisions.get(key) ?? 0) + 1);
        if (!ledger.some(entry => entry.file === file && entry.name === name)) {
          failures.push(
            `${file}:${line} ${name} matches an exported type of ${sdkTypes.get(name)?.join(', ')}; import it or record a justified SDK_TYPE_EXCEPTIONS entry`
          );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return [...failures, ...checkLedger(sources, sdkTypes, ledger, collisions)];
}

function checkLedger(
  sources: ReadonlyMap<string, string>,
  sdkTypes: SdkTypeNames,
  ledger: readonly SdkTypeException[],
  collisions: ReadonlyMap<string, number>
): string[] {
  const failures: string[] = [];
  const recorded = new Set<string>();
  for (const entry of ledger) {
    const key = `${entry.file}:${entry.name}`;
    if (recorded.has(key)) failures.push(`${key}: duplicate SDK type ledger entry`);
    recorded.add(key);
    if (!entry.reason.trim()) failures.push(`${key}: SDK type ledger entry needs a reason`);
    if (!collisions.has(key)) failures.push(`${key}: stale SDK type ledger entry; remove it`);
    if ((collisions.get(key) ?? 0) > 1)
      failures.push(`${key}: multiple declarations cannot share one ledger entry`);
    if (entry.kind === 'boundary') failures.push(...checkBoundary(entry, sources, sdkTypes));
  }
  return failures;
}

function checkBoundary(
  entry: Extract<SdkTypeException, { kind: 'boundary' }>,
  sources: ReadonlyMap<string, string>,
  sdkTypes: SdkTypeNames
): string[] {
  const failures: string[] = [];
  const key = `${entry.file}:${entry.name}`;
  if (entry.conformanceTest !== CONFORMANCE) {
    failures.push(`${key}: boundary comparisons must use ${CONFORMANCE}`);
  } else {
    const proof = sources.get(CONFORMANCE);
    if (proof === undefined)
      failures.push(`${key}: conformance file does not exist: ${CONFORMANCE}`);
    else failures.push(...checkComparison(entry, proof));
  }
  if (
    !sdkTypes
      .get(entry.name)
      ?.some(sdk => entry.sdkModule === sdk || entry.sdkModule.startsWith(`${sdk}/`))
  ) {
    failures.push(`${key}: comparison must import this type from its installed SDK owner`);
  }
  return failures;
}

/**
 * The conformance file must import the entry's own local declaration and SDK export, and assert
 * the entry's relationship between exactly those two, so a comparison cannot drift from the
 * ledger or compare a stand-in.
 */
function checkComparison(
  entry: Extract<SdkTypeException, { kind: 'boundary' }>,
  text: string
): string[] {
  const key = `${entry.file}:${entry.name}`;
  const local = entry.name;
  const sdk = `Sdk${entry.name}`;
  const localModule = `../${entry.file.replace(/\.(?:[cm]?ts|tsx)$/, '')}`;
  const drift =
    entry.comparison === 'fields'
      ? `FieldDrift<${local}, ${sdk}>`
      : entry.comparison === 'sdk-subset'
        ? `Exclude<${sdk}, ${local}>`
        : `Exclude<${local}, ${sdk}>`;
  const source = ts.createSourceFile(CONFORMANCE, text, ts.ScriptTarget.Latest, true);
  const imports = (module: string): ts.ImportSpecifier[] =>
    source.statements.flatMap(statement =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === module &&
      statement.importClause?.namedBindings &&
      ts.isNamedImports(statement.importClause.namedBindings)
        ? [...statement.importClause.namedBindings.elements]
        : []
    );
  const failures: string[] = [];
  if (!imports(localModule).some(spec => !spec.propertyName && spec.name.text === local))
    failures.push(`${key}: ${CONFORMANCE} must import ${local} from '${localModule}'`);
  if (
    !imports(entry.sdkModule).some(
      spec => spec.propertyName?.getText(source) === local && spec.name.text === sdk
    )
  )
    failures.push(
      `${key}: ${CONFORMANCE} must import ${local} as ${sdk} from '${entry.sdkModule}'`
    );
  const asserted = source.statements.some(
    statement =>
      ts.isTypeAliasDeclaration(statement) &&
      statement.type.getText(source).replace(/\s+/g, '') ===
        `AssertNever<${drift}>`.replace(/\s+/g, '')
  );
  if (!asserted) failures.push(`${key}: ${CONFORMANCE} must assert AssertNever<${drift}>`);
  return failures;
}

export function checkRepository(root = REPO_ROOT): string[] {
  const files = gitOutput(
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    root
  ).split('\0');
  const sources = new Map<string, string>();
  for (const file of files) {
    if (isCheckedSource(file) && existsSync(join(root, file)))
      sources.set(file, readFileSync(join(root, file), 'utf8'));
  }
  return checkSources(sources, installedSdkTypes(root));
}

if (import.meta.main) {
  const failures = checkRepository();
  if (failures.length > 0) {
    console.error(
      ['SDK type drift detected:', ...failures.map(failure => `  ${failure}`)].join('\n')
    );
    process.exit(1);
  }
  console.log('SDK type drift check passed.');
}

import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

/** One source file type-checked with the tsconfig that owns it, as type-check resolves it. */
export interface CheckedFile {
  /** Repository-relative, with `/` separators. */
  file: string;
  source: ts.SourceFile;
  checker: ts.TypeChecker;
  options: ts.CompilerOptions;
}

/** `absolute` relative to `root`, with `/` separators. */
export function repositoryPath(root: string, absolute: string): string {
  return relative(root, absolute).replaceAll('\\', '/');
}

function loadOptions(configPath: string): ts.CompilerOptions {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: diagnostic => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    }
  );
  if (parsed === undefined) throw new Error(`Could not read ${configPath}`);
  return parsed.options;
}

/**
 * Each of `files` (repository-relative), loaded into a program of the tsconfig that owns it,
 * grouped by that tsconfig rather than in the order given. A file that does not exist throws
 * `missing(file)`'s message: a renamed file fails the check that names it instead of silently
 * dropping out of it. The owning tsconfigs differ only in module
 * resolution, so the programs share parsed files instead of each parsing the overlapping
 * workspace graph again.
 */
export function checkedFiles(
  root: string,
  files: readonly string[],
  missing: (file: string) => string
): CheckedFile[] {
  const groups = new Map<string, string[]>();
  for (const file of files) {
    const absolute = resolve(root, file);
    if (!ts.sys.fileExists(absolute)) throw new Error(missing(file));
    const config = ts.findConfigFile(dirname(absolute), ts.sys.fileExists);
    if (config === undefined) throw new Error(`No tsconfig.json owns ${file}`);
    groups.set(config, [...(groups.get(config) ?? []), absolute]);
  }
  const parsed = new Map<string, ts.SourceFile | undefined>();
  const checked: CheckedFile[] = [];
  for (const [configPath, absolutes] of groups) {
    const options = loadOptions(configPath);
    const host = ts.createCompilerHost(options);
    const parse = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, ...rest) => {
      if (!parsed.has(fileName)) parsed.set(fileName, parse(fileName, ...rest));
      return parsed.get(fileName);
    };
    const program = ts.createProgram(absolutes, options, host);
    const checker = program.getTypeChecker();
    for (const absolute of absolutes) {
      const source = program.getSourceFile(absolute);
      const file = repositoryPath(root, absolute);
      if (source === undefined) throw new Error(`TypeScript did not load ${file}`);
      checked.push({ file, source, checker, options });
    }
  }
  return checked;
}

/** The repository-relative file `specifier` resolves to from `from`, as type-check resolves it. */
export function resolvedModule(
  root: string,
  from: CheckedFile,
  specifier: string
): string | undefined {
  const target = ts.resolveModuleName(specifier, from.source.fileName, from.options, ts.sys)
    .resolvedModule?.resolvedFileName;
  return target === undefined ? undefined : repositoryPath(root, target);
}

/** A module's own top-level declaration, not a member, a parameter or the module itself. */
function isModuleLevel(declaration: ts.Declaration): boolean {
  const statement = ts.isVariableDeclaration(declaration) ? declaration.parent.parent : declaration;
  return !ts.isSourceFile(statement) && ts.isSourceFile(statement.parent);
}

/** The module-level value `symbol` resolves to, through imports and barrels, and the module declaring it. */
export function moduleLevelValue(
  root: string,
  checker: ts.TypeChecker,
  symbol: ts.Symbol | undefined
): { module: string; name: string } | undefined {
  const target =
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const declaration = target && target.flags & ts.SymbolFlags.Value && target.declarations?.[0];
  if (!target || !declaration || !isModuleLevel(declaration)) return undefined;
  return { module: repositoryPath(root, declaration.getSourceFile().fileName), name: target.name };
}

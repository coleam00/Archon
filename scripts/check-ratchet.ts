import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { brokenSiteLinks } from '../packages/docs-web/src/links';
import { BASELINE_PATH, baselineEntries, parseBaseline } from './check-mock-modules';
import {
  countedWords,
  DOCS_CEILINGS,
  DOCS_DIR,
  type DocsCeilings,
  type DocsChange,
  docsGrowth,
  type Growth,
  isDocsPage,
} from './docs-size';

/**
 * Code may grow freely up to a ceiling; above it, a change may not make it worse. A touched
 * function may not end above `COMPLEXITY_CEILING` with a higher score than at the merge base, and
 * a touched source file may not end above `LINE_CEILING` with more lines than at the merge base.
 * Test files have no line ceiling, because tests grow with the behavior they cover; their
 * functions are scored like any other. The ceilings sit near the 99th percentile of function
 * scores and the 95th percentile of source-file lengths in this repository, so they hold the
 * large files and tangled functions, not ordinary growth. Both sides come from git: the merge base of `baseRef` and HEAD, against the
 * working tree. Nothing is committed as a baseline, so no edit in the change can move the
 * reference point. The file set is the TS/JS sources Biome lints, read from the merge base's
 * `biome.jsonc`, so a change cannot exclude its own file either. Untouched files are not scored.
 *
 * Complexity is SonarSource cognitive complexity per function unit, owned by this script (Biome
 * reports only threshold violations, in prose). Both sides use the same scorer, so its numbers
 * need not match Biome's:
 * - `+1 + nesting` for `if`, `?:`, `switch`, loops and `catch`; their bodies nest one deeper.
 * - `+1` for `else`, `else if` and a labelled `break`/`continue`.
 * - `+1` per run of the same logical operator: `a && b && c` is 1, `a && b || c` is 2.
 * - A nested function is its own unit and adds nothing to the function around it, so a route
 *   table of inline handlers ratchets each handler on its own.
 *
 * A unit's identity is its naming path inside the file (`outer > inner`), so a function that
 * moves between touched files keeps it and is compared with its old score. A function with no
 * base counterpart is new: it is refused only when it lands above the ceiling.
 * Units that share an identity, such as two `xs.forEach(...)` callbacks in one function, cannot
 * be paired one to one, so they compare as lists sorted highest first: no unit may score above
 * the base unit in its position. A sibling added among them can be refused, and waived as usual.
 * When a file gains units of an identity that left another touched file, the moved base scores
 * join that file's list. Partial moves are not tracked: when the source file keeps units of that
 * identity, a unit moved out of it is compared as new.
 *
 * A deliberate increase lands with a `Ratchet-Allow:` trailer on one of the change's commits:
 * `Ratchet-Allow: <path>` for a file's line count, `Ratchet-Allow: <path>:<identity>` for a
 * function. A trailer lives only in the commits after the merge base, so it waives this change
 * and nothing after it.
 *
 * The `mock.module()` baseline (`scripts/mock-module-baseline.json`, owned by
 * `check-mock-modules.ts`) is committed, so its own check cannot tell a grandfathered site from
 * one a change just added with `--write`. Here every entry it gains against the merge base is
 * refused, waived for the whole file by `Ratchet-Allow: scripts/mock-module-baseline.json`.
 *
 * Docs pages are held by words (`docs-size.ts` says which pages and words count). A page may not
 * end above `DOCS_CEILINGS.page` with more words than at the merge base, waived by
 * `Ratchet-Allow: <path>`. The pages an operator gets may not end above `DOCS_CEILINGS.total`
 * together with more words than at the merge base, waived by
 * `Ratchet-Allow: packages/docs-web/src/content/docs`. One change can need both trailers.
 *
 * The command also fails on a broken internal link anywhere in the docs site, touched or not
 * (`packages/docs-web/src/links.ts`). That is not growth: it compares nothing and has no waiver.
 */

const REPO_ROOT = resolve(import.meta.dir, '..');
export const COMPLEXITY_CEILING = 15;
export const LINE_CEILING = 800;
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/)/;
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const LOGICAL_OPERATORS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

type FunctionUnit =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration
  | ts.ConstructorDeclaration;

function isFunctionUnit(node: ts.Node): node is FunctionUnit {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

// A unit's name shows an argument only when it is a simple token. Any other argument, such as
// a callback or an object literal, is `_`: its source would put one callback's body into a
// sibling's identity, so editing `p.then(a => ...)` would rename the `.catch(...)` after it.
function simpleToken(node: ts.Node): string | undefined {
  if (
    ts.isIdentifier(node) ||
    node.kind === ts.SyntaxKind.ThisKeyword ||
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node)
  ) {
    return node.getText();
  }
  if (!ts.isPropertyAccessExpression(node)) return undefined;
  const object = simpleToken(node.expression);
  return object === undefined ? undefined : `${object}.${node.name.text}`;
}

const token = (node: ts.Node): string => simpleToken(node) ?? '_';

function calleeName(node: ts.Expression): string {
  if (ts.isPropertyAccessExpression(node))
    return `${calleeName(node.expression)}.${node.name.text}`;
  if (ts.isElementAccessExpression(node)) {
    return `${calleeName(node.expression)}[${token(node.argumentExpression)}]`;
  }
  if (ts.isCallExpression(node)) {
    return `${calleeName(node.expression)}(${node.arguments.map(token).join(',')})`;
  }
  if (ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node)) {
    return calleeName(node.expression);
  }
  if (ts.isIdentifier(node) || node.kind === ts.SyntaxKind.ThisKeyword) return node.getText();
  return '<expr>';
}

function callLabel(call: ts.CallExpression | ts.NewExpression): string {
  const callee = calleeName(call.expression);
  const argument = call.arguments?.find(candidate => !ts.isFunctionLike(candidate));
  const label = argument === undefined ? '' : (simpleToken(argument) ?? '');
  return `${ts.isNewExpression(call) ? 'new ' : ''}${callee}(${label})`;
}

function unitName(node: FunctionUnit): string {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (ts.isGetAccessorDeclaration(node)) return `get ${node.name.getText()}`;
  if (ts.isSetAccessorDeclaration(node)) return `set ${node.name.getText()}`;
  if (ts.isMethodDeclaration(node)) return node.name.getText();
  if (node.name !== undefined) return node.name.text;
  const parent = node.parent;
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent)
  ) {
    return parent.name.getText();
  }
  if (ts.isExportAssignment(parent)) return 'default';
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return callLabel(parent);
  if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) {
    return parent.parent.name.getText();
  }
  return '<anonymous>';
}

function isNestingStructure(node: ts.Node): boolean {
  return (
    ts.isConditionalExpression(node) ||
    ts.isSwitchStatement(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isCatchClause(node)
  );
}

function score(unit: FunctionUnit): number {
  let total = 0;
  const visit = (node: ts.Node, nesting: number): void => {
    if (isFunctionUnit(node)) return;
    if (ts.isIfStatement(node)) {
      visitIf(node, nesting);
      return;
    }
    if (isNestingStructure(node)) {
      total += 1 + nesting;
      node.forEachChild(child => visit(child, nesting + 1));
      return;
    }
    if ((ts.isBreakStatement(node) || ts.isContinueStatement(node)) && node.label) total += 1;
    if (ts.isBinaryExpression(node) && LOGICAL_OPERATORS.has(node.operatorToken.kind)) {
      const parent = node.parent;
      const continuesRun =
        ts.isBinaryExpression(parent) && parent.operatorToken.kind === node.operatorToken.kind;
      if (!continuesRun) total += 1;
    }
    node.forEachChild(child => visit(child, nesting));
  };
  const visitIf = (node: ts.IfStatement, nesting: number): void => {
    const isElseIf = ts.isIfStatement(node.parent) && node.parent.elseStatement === node;
    total += isElseIf ? 1 : 1 + nesting;
    visit(node.expression, nesting);
    visit(node.thenStatement, nesting + 1);
    const otherwise = node.elseStatement;
    if (otherwise === undefined) return;
    if (ts.isIfStatement(otherwise)) {
      visit(otherwise, nesting);
    } else {
      total += 1;
      visit(otherwise, nesting + 1);
    }
  };
  unit.forEachChild(child => visit(child, 0));
  return total;
}

/** Cognitive complexity per function identity, highest first when units share one. */
export function cognitiveUnits(file: string, source: string): Map<string, number[]> {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const units = new Map<string, number[]>();
  const walk = (node: ts.Node, path: readonly string[]): void => {
    if (isFunctionUnit(node)) {
      const unitPath = [...path, unitName(node)];
      const identity = unitPath.join(' > ');
      units.set(identity, [...(units.get(identity) ?? []), score(node)]);
      node.forEachChild(child => walk(child, unitPath));
      return;
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const classPath = [...path, node.name?.text ?? '<class>'];
      node.forEachChild(child => walk(child, classPath));
      return;
    }
    node.forEachChild(child => walk(child, path));
  };
  walk(sourceFile, []);
  for (const scores of units.values()) scores.sort((a, b) => b - a);
  return units;
}

export function lineCount(source: string): number {
  const newlines = source.split('\n').length - 1;
  return source.length > 0 && !source.endsWith('\n') ? newlines + 1 : newlines;
}

function git(args: readonly string[], repo: string): string {
  const result = Bun.spawnSync(['git', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode === 0) return result.stdout.toString();
  throw new Error(`Git command failed: git ${args.join(' ')}\n${result.stderr.toString().trim()}`);
}

function nulList(output: string): string[] {
  return output.split('\0').filter(entry => entry.length > 0);
}

/** Biome's `files.includes`, last match wins; a pattern also covers everything under it. */
export function biomeScope(biomeConfig: string): (path: string) => boolean {
  const config = Bun.JSONC.parse(biomeConfig) as { files?: { includes?: string[] } };
  const rules = (config.files?.includes ?? ['**']).map(pattern => {
    const glob = pattern.replace(/^!+/, '');
    return {
      include: !pattern.startsWith('!'),
      globs: [new Bun.Glob(glob), new Bun.Glob(`${glob}/**`)],
    };
  });
  return path => {
    if (!SOURCE_FILE.test(path) || path.endsWith('.d.ts')) return false;
    let included = false;
    for (const rule of rules) {
      if (rule.globs.some(glob => glob.match(path))) included = rule.include;
    }
    return included;
  };
}

/**
 * Head path → base path, or null for a file the base does not have. A rename is compared with
 * the file it was renamed from.
 */
function touchedPaths(mergeBase: string, repo: string): Map<string, string | null> {
  const touched = new Map<string, string | null>();
  const entries = nulList(git(['diff', '--name-status', '-z', '-M', mergeBase], repo));
  for (let index = 0; index < entries.length; ) {
    const status = entries[index++];
    if (status.startsWith('R')) {
      const from = entries[index++];
      touched.set(entries[index++], from);
    } else {
      const path = entries[index++];
      touched.set(path, status === 'A' ? null : path);
    }
  }
  for (const path of nulList(git(['ls-files', '--others', '--exclude-standard', '-z'], repo))) {
    touched.set(path, null);
  }
  return touched;
}

function headContent(path: string, repo: string): string | null {
  const file = join(repo, path);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function allowances(mergeBase: string, repo: string): Set<string> {
  const output = git(
    [
      'log',
      '--format=%(trailers:key=Ratchet-Allow,valueonly,separator=%x00)%x00',
      `${mergeBase}..HEAD`,
    ],
    repo
  );
  return new Set(nulList(output).map(value => value.trim()));
}

interface Scores {
  lines: number;
  units: Map<string, number[]>;
}

interface ScoredFile {
  path: string;
  base: Scores | null;
  head: Scores | null;
}

function scored(path: string, content: string | null): Scores | null {
  return content === null
    ? null
    : { lines: lineCount(content), units: cognitiveUnits(path, content) };
}

/** A source file that ends above the line ceiling longer than it was; null otherwise. */
function lineGrowth(
  path: string,
  base: Scores | null,
  head: Scores,
  ceiling: number
): string | null {
  const before = base?.lines ?? 0;
  if (TEST_FILE.test(path) || head.lines <= ceiling || head.lines <= before) return null;
  return `${path}: ${before} -> ${head.lines} lines`;
}

export interface RatchetResult {
  failures: string[];
  allowed: string[];
  /** The trailers that would allow every failure. */
  remedies: string[];
  /** What to do instead of allowing them, once per kind of failure. */
  advice: Set<string>;
}

const CODE_ADVICE = `Above the ceiling (complexity ${COMPLEXITY_CEILING}, ${LINE_CEILING} lines), bring each back to its base value or to the ceiling.`;
const DOCS_ADVICE = `Docs may not grow while a page is over ${DOCS_CEILINGS.page} words or the operator pages together are over ${DOCS_CEILINGS.total}. Edit the page that owns the fact, remove what is told twice, or leave out what \`--help\` already says.`;

/** The ceilings below which code may grow; a test passes its own to exercise the comparison. */
export interface Ceilings {
  complexity: number;
  lines: number;
}

function findMergeBase(repo: string, baseRef: string): string {
  try {
    return git(['merge-base', baseRef, 'HEAD'], repo).trim();
  } catch (error) {
    const branch = baseRef.replace(/^origin\//, '');
    throw new Error(
      `Cannot find the merge base with ${baseRef}. Fetch it first: git fetch origin ${branch}\n${(error as Error).message}`
    );
  }
}

function scoreTouchedFiles(
  repo: string,
  mergeBase: string,
  touched: ReadonlyMap<string, string | null>,
  inScope: (path: string) => boolean
): ScoredFile[] {
  const files: ScoredFile[] = [];
  for (const [headPath, basePath] of touched) {
    const base =
      basePath !== null && inScope(basePath)
        ? scored(basePath, git(['show', `${mergeBase}:${basePath}`], repo))
        : null;
    const head = inScope(headPath) ? scored(headPath, headContent(headPath, repo)) : null;
    if (base !== null || head !== null) files.push({ path: headPath, base, head });
  }

  return files;
}

type MovedUnits = Map<string, { file: string; scores: number[] }>;

function findMovedUnits(files: readonly ScoredFile[]): MovedUnits {
  // Base units whose identity left their file: the candidates a moved function is compared with.
  const moved: MovedUnits = new Map();
  for (const file of files) {
    for (const [identity, before] of file.base?.units ?? []) {
      if (file.head?.units.has(identity)) continue;
      const current = moved.get(identity);
      if (current === undefined || before[0] > current.scores[0]) {
        moved.set(identity, { file: file.path, scores: before });
      }
    }
  }

  return moved;
}

function complexityGrowth(
  { path, base, head }: ScoredFile,
  moved: MovedUnits,
  ceiling: number
): Growth[] {
  const findings: Growth[] = [];
  if (head === null) return findings;
  for (const [identity, afterScores] of head.units) {
    const sameFile = base?.units.get(identity) ?? [];
    // Head units beyond the file's own base count may have moved in, so the moved base scores
    // join the comparison; with no surplus they stay out and cannot excuse a raise.
    const origin = afterScores.length > sameFile.length ? moved.get(identity) : undefined;
    const before = [
      ...sameFile.map(score => ({ score, file: path })),
      ...(origin?.scores.map(score => ({ score, file: origin.file })) ?? []),
    ].sort((a, b) => b.score - a.score);
    // A unit with no base counterpart in its position starts from 0.
    const position = afterScores.findIndex(
      (after, index) => after > ceiling && after > (before[index]?.score ?? 0)
    );
    if (position === -1) continue;
    const { score, file } = before[position] ?? { score: 0, file: path };
    const from = file === path ? '' : ` (base: ${file})`;
    findings.push({
      finding: `${path}: \`${identity}\` cognitive complexity ${score} -> ${afterScores[position]}${from}`,
      key: `${path}:${identity}`,
    });
  }
  return findings;
}

/** Growth of the docs pages this change touches, and of the total they are part of. */
function docsFindings(
  mergeBase: string,
  touched: ReadonlyMap<string, string | null>,
  repo: string,
  ceilings: DocsCeilings
): Growth[] {
  const headWords = (path: string): number => countedWords(headContent(path, repo) ?? '');
  const changes: DocsChange[] = [];
  for (const [path, basePath] of touched) {
    const wasPage = basePath !== null && isDocsPage(basePath);
    if (!wasPage && !isDocsPage(path)) continue;
    changes.push({
      path,
      basePath,
      before: wasPage ? countedWords(git(['show', `${mergeBase}:${basePath}`], repo)) : 0,
      after: isDocsPage(path) ? headWords(path) : 0,
    });
  }
  if (changes.length === 0) return [];
  const pages = git(
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', DOCS_DIR],
    repo
  );
  const words = new Map(nulList(pages).map(path => [path, headWords(path)]));
  return docsGrowth(changes, words, ceilings);
}

export function checkRatchet(
  repo: string,
  baseRef: string,
  ceilings: Ceilings = { complexity: COMPLEXITY_CEILING, lines: LINE_CEILING },
  docsCeilings: DocsCeilings = DOCS_CEILINGS
): RatchetResult {
  const mergeBase = findMergeBase(repo, baseRef);
  const inScope = biomeScope(git(['show', `${mergeBase}:biome.jsonc`], repo));
  const touched = touchedPaths(mergeBase, repo);
  const files = scoreTouchedFiles(repo, mergeBase, touched, inScope);
  const moved = findMovedUnits(files);

  const allow = allowances(mergeBase, repo);
  const result: RatchetResult = { failures: [], allowed: [], remedies: [], advice: new Set() };
  const report = ({ finding, key }: Growth, advice: string): void => {
    if (allow.has(key)) {
      result.allowed.push(`${finding} (allowed by Ratchet-Allow: ${key})`);
    } else {
      result.failures.push(finding);
      result.remedies.push(`Ratchet-Allow: ${key}`);
      result.advice.add(advice);
    }
  };

  for (const { path, base, head } of files) {
    if (head === null) continue;
    for (const growth of complexityGrowth({ path, base, head }, moved, ceilings.complexity)) {
      report(growth, CODE_ADVICE);
    }
    const grown = lineGrowth(path, base, head, ceilings.lines);
    if (grown !== null) report({ finding: grown, key: path }, CODE_ADVICE);
  }
  mockBaselineGrowth(mergeBase, touched, repo).forEach(entry =>
    report({ finding: `${BASELINE_PATH}: gains ${entry}`, key: BASELINE_PATH }, CODE_ADVICE)
  );
  for (const growth of docsFindings(mergeBase, touched, repo, docsCeilings)) {
    report(growth, DOCS_ADVICE);
  }
  return result;
}

/** Entries the mock.module() baseline has at HEAD and not at the merge base. */
function mockBaselineGrowth(
  mergeBase: string,
  touched: ReadonlyMap<string, string | null>,
  repo: string
): string[] {
  const basePath = touched.get(BASELINE_PATH);
  if (basePath === undefined) return [];
  const headText = headContent(BASELINE_PATH, repo);
  const before =
    basePath === null
      ? new Set<string>()
      : baselineEntries(parseBaseline(git(['show', `${mergeBase}:${basePath}`], repo)));
  const after = headText === null ? new Set<string>() : baselineEntries(parseBaseline(headText));
  return [...after].filter(entry => !before.has(entry));
}

/** `--base <ref>` names the base; without it, `origin/$GITHUB_BASE_REF` as CI sets it, or `origin/dev`. */
function baseRefFrom(argv: readonly string[]): string {
  if (argv.length === 0) return `origin/${process.env.GITHUB_BASE_REF || 'dev'}`;
  if (argv.length === 2 && argv[0] === '--base' && argv[1].length > 0) return argv[1];
  throw new Error(
    `unsupported arguments: ${argv.join(' ')}\nUsage: bun run check:ratchet [--base <ref>]`
  );
}

if (import.meta.main) {
  const result = checkRatchet(REPO_ROOT, baseRefFrom(Bun.argv.slice(2)));
  const broken = await brokenSiteLinks();
  for (const line of result.allowed) console.log(line);
  if (result.failures.length > 0) {
    console.error(
      [
        'Ratchet failed:',
        ...result.failures.map(failure => `  ${failure}`),
        ...result.advice,
        "To land an increase on purpose, add a commit trailer for it and say why in that commit's message:",
        ...result.remedies.map(remedy => `  ${remedy}`),
      ].join('\n')
    );
  }
  if (broken.length > 0) {
    console.error(
      [
        `Broken links in ${DOCS_DIR}:`,
        ...broken.map(link => `  ${link}`),
        'Point each at a page or heading that exists. No trailer allows a broken link.',
      ].join('\n')
    );
  }
  if (result.failures.length > 0 || broken.length > 0) process.exit(1);
  console.log('Ratchet check passed.');
}

import { relative, isAbsolute, posix } from 'node:path';
import { parseArgs } from 'node:util';
import { discoverPackageTestFiles, resolvePackageTestGroups } from './package-test-groups';

// Bun's value-taking test options must not become file selectors. Boolean and
// inline options are forwarded without needing an entry here.
const valueOptions = [
  'timeout',
  'rerun-each',
  'retry',
  'seed',
  'coverage-reporter',
  'coverage-dir',
  'reporter',
  'reporter-outfile',
  'max-concurrency',
  'path-ignore-patterns',
  'parallel-delay',
  'shard',
  'timings',
  'require',
  'import',
  'config',
  'env-file',
  'tsconfig-override',
  'define',
  'loader',
  'conditions',
];

export function parseTestArguments(requested: string[]) {
  const { tokens } = parseArgs({
    args: requested,
    strict: false,
    allowPositionals: true,
    tokens: true,
    options: {
      ...Object.fromEntries(valueOptions.map(name => [name, { type: 'string' as const }])),
      'test-name-pattern': { type: 'string', short: 't' },
      preload: { type: 'string', short: 'r' },
    },
  });
  const optionTokens = tokens.filter(token => token.kind === 'option');
  const positionals = tokens
    .filter(token => token.kind === 'positional')
    .filter(token => {
      const previous = optionTokens.find(option => option.index === token.index - 1);
      if (previous?.value !== undefined) return true;
      if (previous?.name === 'bail' || previous?.name === 'parallel') {
        return !Number.isInteger(Number(token.value));
      }
      return true;
    });
  return { optionTokens, positionals };
}

export function junitDestination(
  optionTokens: ReturnType<typeof parseTestArguments>['optionTokens']
) {
  return optionTokens.filter(token => token.name === 'reporter').at(-1)?.value === 'junit'
    ? optionTokens.filter(token => token.name === 'reporter-outfile').at(-1)?.value
    : undefined;
}

/**
 * Whether the arguments name a console reporter (`--reporter=dots`). Bun keeps only the last
 * `--reporter`, so the runner's own JUnit pair would replace it.
 */
export function namesConsoleReporter(
  optionTokens: ReturnType<typeof parseTestArguments>['optionTokens']
): boolean {
  return (
    optionTokens.some(token => token.name === 'reporter') &&
    junitDestination(optionTokens) === undefined
  );
}

export function normalizeTestSelector(packageDirectory: string, value: string): string {
  const selector = (isAbsolute(value) ? relative(packageDirectory, value) : value).replaceAll(
    '\\',
    '/'
  );
  return posix.normalize(selector).replace(/^\.\//, '');
}

export function resolveRequestedTestGroups(
  packageDirectory: string,
  manifest: unknown,
  requested: string[]
) {
  const { optionTokens, positionals } = parseTestArguments(requested);
  const selectors = positionals.map(({ value }) => normalizeTestSelector(packageDirectory, value));
  const inventory = discoverPackageTestFiles(packageDirectory);
  const files = inventory.filter(
    file => selectors.length === 0 || selectors.some(selector => file.includes(selector))
  );
  const groups = (
    files.length === 0 ? [] : resolvePackageTestGroups(packageDirectory, manifest, files)
  ).filter(group => group.length > 0);
  const selectorIndices = new Set(positionals.map(token => token.index));
  const options = requested.filter((_, index) => !selectorIndices.has(index));
  return {
    // Let Bun own no-match errors and flags such as --help or --pass-with-no-tests.
    groups:
      groups.length === 0
        ? [requested]
        : groups.map(group => [...options, ...group.map(file => `./${file}`)]),
    hasShard: optionTokens.some(token => token.name === 'shard'),
    namePattern:
      groups.length > 0
        ? optionTokens.filter(token => token.name === 'test-name-pattern').at(-1)?.value
        : undefined,
    reporterOutfile: junitDestination(optionTokens),
  };
}

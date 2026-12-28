import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  collectBundleSources,
  readBundleIndex,
} from '../packages/workflows/src/defaults/bundle-inventory';
import {
  changedFilesBetween,
  coverageFromScheduledRuns,
  dispatchDecision,
  namedFiles,
  packRunnerInputs,
  pullRequestRange,
  scheduleDecision,
  shouldRunEveryJob,
  shouldRunPackTests,
  shouldRunPushOnlyJob,
  shouldRunTestSuite,
  shouldRunWorkspaceTests,
  workspaceTestInputs,
  type Mode,
} from './should-run-test-suite';

const SCRIPT = resolve(import.meta.dir, 'should-run-test-suite.ts');

/** Runs the script the way the workflow does: GitHub names the event and hands over its payload. */
function runDecision(
  trackTempRoot: (root: string) => string,
  eventName: string,
  payload: Record<string, unknown>,
  cwd = process.cwd(),
  args: readonly string[] = []
): { exitCode: number; stdout: string; stderr: string } {
  const eventDir = trackTempRoot(mkdtempSync(join(tmpdir(), 'run-suite-event-')));
  const eventPath = join(eventDir, 'event.json');
  writeFileSync(eventPath, JSON.stringify(payload));
  const result = Bun.spawnSync(['bun', SCRIPT, ...args], {
    cwd,
    // The preload blanks GITHUB_TOKEN, which keeps every decision here away from the GitHub API.
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString(),
  };
}

/**
 * The end of `path` left after the longest root a test may hold in a constant: the docs content
 * folder, the page's package, or `packages/`. Every longer spelling contains it. The lookahead
 * keeps a folder in it, because a bare filename is a fixture name.
 */
function shortestNamedPath(path: string): string {
  return path.replace(/^packages\/(?:docs-web\/src\/content\/docs\/|[^/]+\/)?(?=.*\/)/, '');
}

/**
 * The tracked pages each test names, even in a comment: by the path from the repository root, from
 * `packages/`, from the page's package or the docs content folder, or relative to the test file.
 * Bare filenames refer to fixtures. A path split at any other folder is not seen.
 */
function markdownTestInputs(repo: string): Map<string, Set<string>> {
  const tracked = gitIn(repo, 'ls-files', '-z').split('\0').filter(Boolean);
  const markdown = tracked.filter(file => file.includes('/') && /\.mdx?$/.test(file));
  const wanted = new Set(markdown);
  const tests = tracked.filter(file => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file));
  const inputs = new Map<string, Set<string>>();
  for (const test of tests) {
    const source = readFileSync(join(repo, test), 'utf8');
    const resolved = new Set(namedFiles(source, test, wanted));
    for (const path of markdown) {
      if (!source.includes(shortestNamedPath(path)) && !resolved.has(path)) continue;
      const readers = inputs.get(path) ?? new Set<string>();
      readers.add(test);
      inputs.set(path, readers);
    }
  }
  return inputs;
}

function omittedMarkdownInputs(inputs: Map<string, Set<string>>): string[] {
  return [...inputs]
    .filter(([path]) => !shouldRunTestSuite([path]))
    .map(([path, readers]) => `${path} named by ${[...readers].join(', ')}`);
}

describe('test-suite change decision', () => {
  const trackTempRoot = trackTempRoots();
  const workspaceInputs = workspaceTestInputs(resolve(import.meta.dir, '..'));

  test('every directory-qualified tracked Markdown path named by tests runs the suite', () => {
    const inputs = markdownTestInputs(resolve(import.meta.dir, '..'));
    expect(inputs.size).toBeGreaterThan(0);
    expect(omittedMarkdownInputs(inputs)).toEqual([]);
  });

  test.each([
    'packages/docs-web/src/content/docs/reference/database.md',
    'packages/docs-web/src/content/docs/getting-started/operate.md',
    'packages/docs-web/src/content/docs/deployment/docker.md',
    '.archon/architecture.md',
    'packages/providers/src/codex/protocol/README.md',
    'packages/docs-web/src/content/docs/reference/api.md',
    'packages/docs-web/src/content/docs/reference/node-execution.md',
    'packages/docs-web/src/content/docs/deployment/reverse-proxy.md',
    'packages/docs-web/src/content/docs/guides/workflow-triggers.md',
    'packages/docs-web/src/content/docs/reference/security.md',
    'packages/docs-web/src/content/docs/reference/workflow-language.md',
    'packages/docs-web/src/content/docs/guides/metrics.md',
  ])('runs suite and workspace tests for required Markdown input %s', file => {
    expect(shouldRunTestSuite([file])).toBe(true);
    expect(shouldRunWorkspaceTests([file], workspaceInputs)).toBe(true);
  });

  test('an unknown source file runs the suite', () => {
    expect(shouldRunTestSuite(['unknown.ts'])).toBe(true);
  });

  test('each detected spelling of a page path exposes an omission, while bare filenames do not', () => {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'markdown-inputs-')));
    mkdirSync(join(repo, 'docs'));
    writeFileSync(join(repo, 'docs/new-input.md'), 'input');
    writeFileSync(join(repo, 'docs/comment.md'), 'prose');
    writeFileSync(join(repo, 'docs/unread.md'), 'prose');
    writeFileSync(join(repo, 'README.md'), 'prose');
    writeFileSync(
      join(repo, 'reader.test.ts'),
      `
      import { readFileSync } from 'node:fs';
      const paths = ['docs/new-input.md'];
      for (const path of paths) readFileSync(path, 'utf8');
      // docs/comment.md
      readFileSync('README.md', 'utf8');
    `
    );
    const pages = [
      // Beside the reader's folder, so only resolving its relative paths finds them.
      'app/src/pages/join.md',
      'app/src/pages/resolve.md',
      'app/src/pages/url.md',
      'app/src/pages/unread.md',
      // Shares its bare name with the fixture `reader.test.ts` reads.
      'app/README.md',
      'docs-web/src/content/docs/section/docs-root.mdx',
      'site/pages/package-root.md',
      'site/packages-root.md',
    ];
    for (const page of pages) {
      const path = join(repo, 'packages', page);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'page');
    }
    const relativeReader = 'packages/app/src/tests/relative.test.ts';
    mkdirSync(dirname(join(repo, relativeReader)));
    writeFileSync(
      join(repo, relativeReader),
      `
      readFileSync(join(import.meta.dir, '../pages/join.md'), 'utf8');
      readFileSync(resolve(import.meta.dir, '../pages/resolve.md'), 'utf8');
      readFileSync(new URL('../pages/url.md', import.meta.url), 'utf8');
      readFileSync(join(docsRoot, 'section/docs-root.mdx'), 'utf8');
      readFileSync(join(siteRoot, 'pages/package-root.md'), 'utf8');
      readFileSync(join(packagesRoot, 'site/packages-root.md'), 'utf8');
    `
    );
    gitIn(repo, 'init', '-q');
    gitIn(repo, 'add', '.');

    expect(omittedMarkdownInputs(markdownTestInputs(repo)).sort()).toEqual([
      'docs/comment.md named by reader.test.ts',
      'docs/new-input.md named by reader.test.ts',
      `packages/app/src/pages/join.md named by ${relativeReader}`,
      `packages/app/src/pages/resolve.md named by ${relativeReader}`,
      `packages/app/src/pages/url.md named by ${relativeReader}`,
      `packages/docs-web/src/content/docs/section/docs-root.mdx named by ${relativeReader}`,
      `packages/site/packages-root.md named by ${relativeReader}`,
      `packages/site/pages/package-root.md named by ${relativeReader}`,
    ]);
  });

  test.each(['push', 'pull_request'])('%s skips Markdown-only changes', () => {
    expect(shouldRunTestSuite(['README.md', 'packages/core/notes.md'])).toBe(false);
  });

  test.each(['push', 'pull_request'])('%s skips docs-source-only changes', () => {
    expect(
      shouldRunTestSuite([
        'packages/docs-web/src/content/docs/guide.mdx',
        'packages/docs-web/public/logo.svg',
      ])
    ).toBe(false);
  });

  test.each(['push', 'pull_request'])('%s runs when the docs manifest changes', () => {
    expect(shouldRunTestSuite(['packages/docs-web/package.json'])).toBe(true);
  });

  test('runs for a non-documentation change after thousands of documentation files', () => {
    const changedFiles = [
      ...Array.from({ length: 3_001 }, (_, index) => `docs/${index}.md`),
      'packages/docs-web/package.json',
    ];

    expect(shouldRunTestSuite(changedFiles)).toBe(true);
  });

  test.each([
    ['.archon/workflows/sdlc/implement/commands/implement.md', 'a packaged command prompt'],
    ['.archon/workflows/sdlc/.shared/policy/triage.md', 'a pack .shared/ document'],
    ['.claude/skills/archon-cli/SKILL.md', 'the bundled CLI skill'],
    ['packages/docs-web/src/content/docs/reference/provider-capabilities.md', 'a generated doc'],
  ])('runs for %s, which is %s rather than prose', file => {
    expect(shouldRunTestSuite([file])).toBe(true);
  });

  test('still skips genuine prose, inside the docs site and out', () => {
    expect(
      shouldRunTestSuite([
        'README.md',
        'AGENTS.md',
        'packages/docs-web/src/content/docs/guides/unread-page.md',
      ])
    ).toBe(false);
  });

  test('skips pack prose outside commands and .shared directories', () => {
    expect(shouldRunTestSuite(['.archon/workflows/example/README.md'])).toBe(false);
  });

  /** `bundle-inventory.ts` selects what the binary embeds, so it owns this family. */
  test('every Markdown file the bundle embeds runs the suite', async () => {
    const repoRoot = resolve(import.meta.dir, '..');
    const sources = await collectBundleSources(
      join(repoRoot, '.archon/workflows'),
      await readBundleIndex()
    );
    const markdown = sources
      .map(source => relative(repoRoot, source.sourcePath).replaceAll('\\', '/'))
      .filter(path => path.endsWith('.md'));

    expect(markdown.length).toBeGreaterThan(0);
    for (const file of markdown) expect([file, shouldRunTestSuite([file])]).toEqual([file, true]);
  });

  /**
   * The exclusion list above is written by hand, so it can only stay true if something checks it
   * against what the build actually reads. `bundled-skill.ts` compiles each of these files into
   * the CLI with a text import, which makes its import list the owning source for that family.
   */
  test('every Markdown file compiled into the CLI skill runs the suite', () => {
    const bundledSkill = readFileSync(
      resolve(import.meta.dir, '../packages/cli/src/bundled-skill.ts'),
      'utf8'
    );
    const imported = [...bundledSkill.matchAll(/'[^']*\/(\.claude\/skills\/[^']+\.md)'/g)].map(
      match => match[1]
    );

    expect(imported.length).toBeGreaterThan(0);
    for (const file of imported) expect(shouldRunTestSuite([file])).toBe(true);
  });

  test('a pull request is judged on its whole diff, never on the previous push', () => {
    // A `synchronize` payload also carries `before`, the previous push's head.
    const synchronize = {
      before: 'previous-push-head',
      after: 'pr-head',
      pull_request: { base: { sha: 'pr-base' }, head: { sha: 'pr-head' } },
    };
    expect(pullRequestRange(synchronize)).toEqual({ base: 'pr-base', head: 'pr-head' });
  });

  test('a payload missing the commits it needs is fatal rather than a skip', () => {
    expect(() => pullRequestRange({})).toThrow('pull_request.base.sha');
  });

  /**
   * A force-push can leave a compared commit unreachable. The decision must still be a decision:
   * an empty stdout here is read as "skip" by every downstream gate.
   */
  test('an unreadable diff resolves to running the suite, with the cause on stderr', () => {
    const unreachable = '1'.repeat(40);
    const result = runDecision(
      trackTempRoot,
      'pull_request',
      { pull_request: { base: { sha: unreachable }, head: { sha: 'HEAD' } } },
      process.cwd()
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('true');
    expect(result.stderr).toContain(`Could not compare ${unreachable}..HEAD`);
  });

  test('a push runs the suite without reading its diff', () => {
    const result = runDecision(trackTempRoot, 'push', { ref: 'refs/heads/dev' });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('true');
    expect(result.stderr).toBe('');
  });

  test('only a push to main runs the whole Windows suite and the scheduled-only tests', () => {
    const decide = (ref: string, mode: string): string =>
      runDecision(trackTempRoot, 'push', { ref }, process.cwd(), [mode]).stdout;

    expect(decide('refs/heads/dev', '--windows-full-suite')).toBe('false');
    expect(decide('refs/heads/dev', '--full-matrix')).toBe('true');
    expect(decide('refs/heads/main', '--windows-full-suite')).toBe('true');
    expect(decide('refs/heads/dev', '--scheduled-tests')).toBe('false');
    expect(decide('refs/heads/main', '--scheduled-tests')).toBe('true');
  });

  test('a bad event stays fatal, so the step cannot publish an empty decision', () => {
    const result = runDecision(trackTempRoot, 'not-a-github-event', {});

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Unsupported GitHub event: not-a-github-event');
  });
});

describe('diff mode', () => {
  const trackTempRoot = trackTempRoots();

  const git = (cwd: string, ...args: string[]): void => {
    const r = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  };

  const commit = (repo: string, file: string, message: string): string => {
    writeFileSync(join(repo, file), `${message}\n`);
    git(repo, 'add', file);
    git(repo, 'commit', '-m', message);
    return Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repo, stdout: 'pipe' })
      .stdout.toString()
      .trim();
  };

  /**
   * The shape that disabled this filter in production: a docs-only branch whose base moved on.
   * A two-dot `git diff base head` also reports the base's own new commit and forces the suite;
   * the merge-base diff reports only what the branch changed.
   */
  function docsBranchWithMovedBase(): { repo: string; base: string; head: string } {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'run-suite-diff-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    commit(repo, 'seed.ts', 'seed');

    git(repo, 'checkout', '-q', '-b', 'docs-branch');
    const head = commit(repo, 'GUIDE.md', 'docs only');

    git(repo, 'checkout', '-q', 'main');
    const base = commit(repo, 'unrelated.ts', 'landed on the base after the branch point');

    return { repo, base, head };
  }

  test('a docs-only branch skips even when the base branch moved on', () => {
    const { repo, base, head } = docsBranchWithMovedBase();
    // Seen red against the previous two-dot call: it also reported `unrelated.ts`.
    expect(changedFilesBetween(base, head, repo)).toEqual(['GUIDE.md']);
    expect(shouldRunTestSuite(changedFilesBetween(base, head, repo))).toBe(false);
    const result = runDecision(
      trackTempRoot,
      'pull_request',
      { pull_request: { base: { sha: base }, head: { sha: head } } },
      repo
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('false');
  });

  test.each(
    process.platform === 'win32'
      ? ['é.yaml']
      : ['é.yaml', 'quote".yaml', 'back\\slash.yaml', 'tab\t.yaml', 'line\n.yaml']
  )('the decision preserves Git-quoted filename %j', filename => {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'run-fixture-path-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'core.quotepath', 'true');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    const base = commit(repo, 'seed.ts', 'seed');
    mkdirSync(join(repo, '.archon/workflows/sdlc/fixtures'), { recursive: true });
    const file = `.archon/workflows/sdlc/fixtures/${filename}`;
    const head = commit(repo, file, 'fixture change');
    expect(changedFilesBetween(base, head, repo)).toEqual([file]);
    const result = runDecision(
      trackTempRoot,
      'pull_request',
      { pull_request: { base: { sha: base }, head: { sha: head } } },
      repo
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('true');
  });

  test('a code change on the branch still runs the suite', () => {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'run-suite-diff-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    const base = commit(repo, 'seed.ts', 'seed');
    git(repo, 'checkout', '-q', '-b', 'code-branch');
    const head = commit(repo, 'feature.ts', 'real code');

    expect(shouldRunTestSuite(changedFilesBetween(base, head, repo))).toBe(true);
  });

  /**
   * The PR #3415 shape: a code push, then a docs-only push. Concurrency cancels the first push's
   * run, so the second push's decision is the only one the PR head gets.
   */
  test('a docs-only push on top of a code push still runs the suite for the pull request', () => {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'run-suite-diff-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    const prBase = commit(repo, 'seed.ts', 'seed');
    git(repo, 'checkout', '-q', '-b', 'feature');
    mkdirSync(join(repo, 'packages/workflows/src'), { recursive: true });
    const codePush = commit(repo, 'packages/workflows/src/dry-run.ts', 'real code');
    const docsPush = commit(repo, 'GUIDE.md', 'docs only');

    const result = runDecision(
      trackTempRoot,
      'pull_request',
      {
        before: codePush,
        after: docsPush,
        pull_request: { base: { sha: prBase }, head: { sha: docsPush } },
      },
      repo
    );

    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('true');
  });
});

describe('inert paths', () => {
  test.each(['.gitignore', 'LICENSE', '.archon/config.example.yaml', 'assets/logo.png'])(
    'skips %s, which no check reads',
    file => {
      expect(shouldRunTestSuite([file])).toBe(false);
    }
  );

  test.each([
    ['Dockerfile', 'the docker-build job'],
    ['.dockerignore', 'the docker-build job'],
    ['biome.jsonc', 'lint and format:check'],
    ['homebrew/archon.rb', 'build:checksums'],
    ['scripts/install.ps1', 'test:install'],
    ['.github/workflows/test.yml', 'the gate itself'],
    ['packages/web/public/favicon.png', 'the web build'],
    ['Caddyfile.example', 'reverse-proxy.test.ts and caddy-recipe.test.ts'],
    ['.env.example', 'caddy-recipe.test.ts'],
    ['deploy/.env.example', 'caddy-recipe.test.ts'],
    ['.gitattributes', 'every checkout'],
  ])('runs for %s, which is read by %s', file => {
    expect(shouldRunTestSuite([file])).toBe(true);
  });
});

describe('decision arguments and events', () => {
  const track = trackTempRoots();
  test.each([
    ['workflow_dispatch', {}],
    ['push', { ref: 'refs/heads/dev' }],
  ] as const)('runs for %s without a diff', (event, payload) => {
    const result = runDecision(track, event, payload, process.cwd());
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('true');
  });
  test.each([{ args: ['--unsupported'] }, { args: ['--workspace-tests', '--unsupported'] }])(
    'rejects unknown arguments %j',
    ({ args }) => {
      const result = runDecision(track, 'workflow_dispatch', {}, process.cwd(), args);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toBe('');
    }
  );
  test('rejects malformed events', () => {
    const result = runDecision(track, 'pull_request', {}, process.cwd());
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe('');
  });
});

describe('workspace test selection', () => {
  const track = trackTempRoots();
  const REPO_ROOT = resolve(import.meta.dir, '..');
  const inputs = workspaceTestInputs(REPO_ROOT);

  test('derives the root scripts the package tests read from this repository', () => {
    for (const runnerFile of [
      'scripts/package-tests.ts',
      'scripts/package-test-groups.ts',
      'scripts/test-preload.ts',
      'scripts/check-schema-upgrades.ts',
    ]) {
      expect(inputs.has(runnerFile)).toBe(true);
    }
    expect(inputs.has('scripts/should-run-test-suite.ts')).toBe(false);
  });

  test('skips for root scripts no package test reads, and for prose', () => {
    expect(
      shouldRunWorkspaceTests(
        ['scripts/should-run-test-suite.ts', 'scripts/should-run-test-suite.test.ts', 'NOTES.md'],
        inputs
      )
    ).toBe(false);
  });

  test.each([
    'scripts/package-tests.ts',
    'packages/core/src/index.ts',
    '.archon/scripts/__tests__/x.test.ts',
    '.github/workflows/test.yml',
  ])('runs for %s', file => {
    expect(shouldRunWorkspaceTests(['scripts/should-run-test-suite.ts', file], inputs)).toBe(true);
  });

  test('a deleted root script a package still names counts as an input', () => {
    const root = track(mkdtempSync(join(tmpdir(), 'workspace-inputs-')));
    gitIn(root, 'init', '-q', '-b', 'main');
    mkdirSync(join(root, 'packages/a'), { recursive: true });
    writeFileSync(join(root, 'packages/a/package.json'), '{"test":"bun ../../scripts/gone.ts"}');
    gitIn(root, 'add', '.');
    expect(workspaceTestInputs(root).has('scripts/gone.ts')).toBe(false);
    expect(workspaceTestInputs(root, ['scripts/gone.ts']).has('scripts/gone.ts')).toBe(true);
  });

  test('the script decides a pull request from its diff and the derived inputs', () => {
    const repo = track(mkdtempSync(join(tmpdir(), 'workspace-decision-')));
    gitIn(repo, 'init', '-q', '-b', 'main');
    gitIn(repo, 'config', 'user.email', 'test@example.com');
    gitIn(repo, 'config', 'user.name', 'Test');
    mkdirSync(join(repo, 'packages/a'), { recursive: true });
    mkdirSync(join(repo, 'scripts'));
    writeFileSync(join(repo, 'packages/a/package.json'), '{"test":"bun ../../scripts/run.ts"}');
    writeFileSync(join(repo, 'scripts/run.ts'), "import './shared';\n");
    writeFileSync(join(repo, 'scripts/shared.ts'), '');
    writeFileSync(join(repo, 'scripts/tool.ts'), '');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'seed');
    const base = gitIn(repo, 'rev-parse', 'HEAD');

    const decide = (file: string): string => {
      gitIn(repo, 'checkout', '-q', '-B', 'change', base);
      writeFileSync(join(repo, file), 'changed\n');
      gitIn(repo, 'commit', '-q', '-am', `change ${file}`);
      const head = gitIn(repo, 'rev-parse', 'HEAD');
      const result = runDecision(
        track,
        'pull_request',
        { pull_request: { base: { sha: base }, head: { sha: head } } },
        repo,
        ['--workspace-tests']
      );
      expect(result.exitCode).toBe(0);
      return result.stdout;
    };

    expect(decide('scripts/tool.ts')).toBe('false');
    expect(decide('scripts/shared.ts')).toBe('true');
  });
});

describe('pack test selection', () => {
  const track = trackTempRoots();
  const REPO_ROOT = resolve(import.meta.dir, '..');
  const runner = packRunnerInputs(REPO_ROOT);

  test('derives the root scripts that run the pack shard', () => {
    for (const file of [
      'scripts/validate.ts',
      'scripts/repo-tests.ts',
      'scripts/bun-test-command.ts',
    ]) {
      expect(runner.has(file)).toBe(true);
    }
    expect(runner.has('scripts/should-run-test-suite.ts')).toBe(false);
  });

  test.each([
    '.archon/workflows/sdlc/intake/intake.yaml',
    '.archon/workflows/sdlc/.shared/merge.ts',
    '.archon/scripts/__tests__/merge-queue.test.ts',
    '.archon/sdlc/policy/maintainers.json',
    '.archon/config.yaml',
    'packages/cli/src/commands/state.ts',
    'packages/workflows/src/executor.ts',
    'packages/forge/src/index.ts',
    'packages/paths/src/archon-paths.ts',
    'scripts/test-preload.ts',
    'scripts/bun-test-command.ts',
  ])('runs for %s', file => {
    expect(shouldRunPackTests(['README.md', file], runner)).toBe(true);
  });

  test.each([
    'packages/core/src/index.ts',
    'packages/web/src/App.tsx',
    'scripts/should-run-test-suite.ts',
    '.archon/scripts/NOTES.md',
    '.archon/commands/NOTES.md',
    '.archon/sdlc/NOTES.md',
  ])('skips for %s', file => {
    expect(shouldRunPackTests([file], runner)).toBe(false);
  });

  test('the script decides a pull request from its diff', () => {
    const repo = track(mkdtempSync(join(tmpdir(), 'pack-decision-')));
    gitIn(repo, 'init', '-q', '-b', 'main');
    gitIn(repo, 'config', 'user.email', 'test@example.com');
    gitIn(repo, 'config', 'user.name', 'Test');
    mkdirSync(join(repo, '.archon/scripts'), { recursive: true });
    mkdirSync(join(repo, 'packages/core'), { recursive: true });
    writeFileSync(join(repo, '.archon/scripts/queue.ts'), '');
    writeFileSync(join(repo, 'packages/core/db.ts'), '');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'seed');
    const base = gitIn(repo, 'rev-parse', 'HEAD');

    const decide = (file: string, mode: string): string => {
      gitIn(repo, 'checkout', '-q', '-B', 'change', base);
      writeFileSync(join(repo, file), 'changed\n');
      gitIn(repo, 'commit', '-q', '-am', `change ${file}`);
      const head = gitIn(repo, 'rev-parse', 'HEAD');
      const result = runDecision(
        track,
        'pull_request',
        { pull_request: { base: { sha: base }, head: { sha: head } } },
        repo,
        [mode]
      );
      expect(result.exitCode).toBe(0);
      return result.stdout;
    };

    for (const mode of ['--pack-tests', '--pack-fixtures']) {
      expect(decide('.archon/scripts/queue.ts', mode)).toBe('true');
      expect(decide('packages/core/db.ts', mode)).toBe('false');
    }
  });

  test.each([
    ['--pack-tests', { 'pack-tests': 'true', 'pack-fixtures': 'false' }, 'true'],
    ['--pack-tests', { 'pack-tests': 'false', 'pack-fixtures': 'true' }, 'false'],
    ['--pack-fixtures', { 'pack-tests': 'false', 'pack-fixtures': 'true' }, 'true'],
    ['--pack-fixtures', {}, 'false'],
    [undefined, { 'pack-tests': 'false' }, 'true'],
    ['--workspace-tests', { 'pack-tests': 'false' }, 'true'],
    ['--full-matrix', {}, 'true'],
    ['--windows-full-suite', {}, 'false'],
    ['--windows-full-suite', { 'windows-full-suite': 'true' }, 'true'],
    ['--scheduled-tests', {}, 'false'],
    ['--scheduled-tests', { 'scheduled-tests': 'true' }, 'true'],
    ['--docker-build', {}, 'true'],
    ['--serve-binary', {}, 'true'],
  ])('a dispatch with %s and inputs %j decides %s', (mode, inputs, expected) => {
    const result = runDecision(
      track,
      'workflow_dispatch',
      { inputs },
      process.cwd(),
      mode ? [mode] : []
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(expected);
  });

  test('a dispatch input that is not a boolean is fatal', () => {
    expect(() => dispatchDecision('pack-tests', { inputs: { 'pack-tests': 'yes' } })).toThrow(
      'not a boolean'
    );
    expect(dispatchDecision('pack-tests', { inputs: { 'pack-tests': true } })).toBe(true);
  });

  test('every opt-in mode has the boolean dispatch input of its name in test.yml', () => {
    const workflow = Bun.YAML.parse(
      readFileSync(resolve(REPO_ROOT, '.github/workflows/test.yml'), 'utf8')
    ) as { on: { workflow_dispatch: { inputs: Record<string, unknown> } } };
    for (const mode of ['pack-tests', 'pack-fixtures', 'windows-full-suite', 'scheduled-tests']) {
      expect(workflow.on.workflow_dispatch.inputs[mode]).toMatchObject({
        type: 'boolean',
        default: false,
      });
    }
  });
});

describe('what a pull request leaves to the push', () => {
  const track = trackTempRoots();
  const runner = packRunnerInputs(resolve(import.meta.dir, '..'));
  const MODES = [
    '--full-matrix',
    '--windows-full-suite',
    '--scheduled-tests',
    '--docker-build',
    '--serve-binary',
  ] as const;

  test.each([
    '.github/workflows/test.yml',
    '.github/workflows/release.yml',
    'package.json',
    'bun.lock',
    'bunfig.toml',
    'scripts/validate.ts',
    'scripts/repo-tests.ts',
    'scripts/bun-test-command.ts',
    'scripts/should-run-test-suite.ts',
    'scripts/test-suite-outcome.ts',
  ])('a change to %s runs every job', file => {
    expect(shouldRunEveryJob(['README.md', file], runner)).toBe(true);
  });

  test.each([
    'packages/core/src/index.ts',
    'packages/paths/src/archon-paths.ts',
    'Dockerfile',
    'scripts/build-binaries.sh',
    '.github/workflows/README.md',
  ])('a change to %s does not run every job', file => {
    expect(shouldRunEveryJob([file], runner)).toBe(false);
  });

  test('a job comes back for the paths it exists to check, and only that job', () => {
    expect(shouldRunPushOnlyJob('docker-build', ['README.md', 'Dockerfile'])).toBe(true);
    expect(shouldRunPushOnlyJob('serve-binary', ['scripts/build-binaries.sh'])).toBe(true);
    expect(shouldRunPushOnlyJob('serve-binary', ['scripts/compile-archon.ts'])).toBe(true);
    expect(shouldRunPushOnlyJob('serve-binary', ['scripts/smoke-release-binaries.ts'])).toBe(true);
    expect(shouldRunPushOnlyJob('serve-binary', ['Dockerfile'])).toBe(false);
    expect(shouldRunPushOnlyJob('docker-build', ['packages/core/src/index.ts'])).toBe(false);
    // No path list names platform-dependent code, so only a run of every job has the Windows
    // legs and the macOS job.
    expect(shouldRunPushOnlyJob('full-matrix', ['Dockerfile', 'packages/paths/src/a.ts'])).toBe(
      false
    );
  });

  test('the script decides a pull request from its diff', () => {
    const repo = track(mkdtempSync(join(tmpdir(), 'push-only-decision-')));
    gitIn(repo, 'init', '-q', '-b', 'main');
    gitIn(repo, 'config', 'user.email', 'test@example.com');
    gitIn(repo, 'config', 'user.name', 'Test');
    mkdirSync(join(repo, 'packages/core'), { recursive: true });
    mkdirSync(join(repo, '.github/workflows'), { recursive: true });
    for (const file of ['packages/core/db.ts', 'Dockerfile', '.github/workflows/test.yml']) {
      writeFileSync(join(repo, file), '');
    }
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'seed');
    const base = gitIn(repo, 'rev-parse', 'HEAD');

    const decide = (file: string): Record<string, string> => {
      gitIn(repo, 'checkout', '-q', '-B', 'change', base);
      writeFileSync(join(repo, file), 'changed\n');
      gitIn(repo, 'commit', '-q', '-am', `change ${file}`);
      const head = gitIn(repo, 'rev-parse', 'HEAD');
      return Object.fromEntries(
        [...MODES, '--pack-fixtures'].map(mode => {
          const result = runDecision(
            track,
            'pull_request',
            { pull_request: { base: { sha: base }, head: { sha: head } } },
            repo,
            [mode]
          );
          expect(result.exitCode).toBe(0);
          return [mode, result.stdout];
        })
      );
    };

    expect(decide('packages/core/db.ts')).toEqual({
      '--full-matrix': 'false',
      '--windows-full-suite': 'false',
      '--scheduled-tests': 'false',
      '--docker-build': 'false',
      '--serve-binary': 'false',
      '--pack-fixtures': 'false',
    });
    expect(decide('Dockerfile')).toEqual({
      '--full-matrix': 'false',
      '--windows-full-suite': 'false',
      '--scheduled-tests': 'false',
      '--docker-build': 'true',
      '--serve-binary': 'false',
      '--pack-fixtures': 'false',
    });
    expect(decide('.github/workflows/test.yml')).toEqual({
      '--full-matrix': 'true',
      '--windows-full-suite': 'true',
      '--scheduled-tests': 'true',
      '--docker-build': 'true',
      '--serve-binary': 'true',
      '--pack-fixtures': 'true',
    });
  });
});

function gitIn(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

describe('a scheduled run', () => {
  const HEAD = 'dev-head';
  const RUNS = `actions/workflows/test.yml/runs?event=schedule&head_sha=${HEAD}&status=completed`;
  const RUN_URL = 'https://github.com/coleam00/Archon/actions/runs/9';
  const SCHEDULED_MODES: Mode[] = [
    'windows-full-suite',
    'scheduled-tests',
    'pack-tests',
    'pack-fixtures',
  ];
  const OTHER_MODES: Mode[] = ['suite', 'workspace', 'full-matrix', 'docker-build', 'serve-binary'];

  const coverage = (answer: unknown) =>
    coverageFromScheduledRuns(HEAD, async path => {
      if (path !== RUNS) throw new Error(`unexpected GET ${path}`);
      if (answer instanceof Error) throw answer;
      return answer;
    });
  const runsWith = (...conclusions: string[]) => ({
    workflow_runs: conclusions.map(conclusion => ({ conclusion, html_url: RUN_URL })),
  });

  test('dev moved since a scheduled run covered it: the scheduled jobs run', async () => {
    const result = await coverage(runsWith());
    expect(result.covered).toBe(false);
    for (const mode of SCHEDULED_MODES) expect(scheduleDecision(mode, result)).toBe(true);
  });

  test.each(['success', 'failure'])(
    'a %s scheduled run at the same commit covers it, so nothing runs',
    async conclusion => {
      const result = await coverage(runsWith('cancelled', conclusion));
      expect(result).toEqual({ covered: true, why: expect.stringContaining(RUN_URL) });
      for (const mode of SCHEDULED_MODES) expect(scheduleDecision(mode, result)).toBe(false);
    }
  );

  test('a cancelled run covers nothing, and neither does an unreadable answer', async () => {
    expect((await coverage(runsWith('cancelled'))).covered).toBe(false);
    expect((await coverage(new Error('answered 502'))).covered).toBe(false);
    expect((await coverage({ message: 'Not Found' })).covered).toBe(false);
  });

  test.each(OTHER_MODES)('%s never runs on a schedule', mode => {
    expect(scheduleDecision(mode, { covered: false, why: 'dev moved' })).toBe(false);
  });
});

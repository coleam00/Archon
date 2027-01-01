import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { removeTempTree } from './test-utils';

import { parseSettingSources, resolveSkillDirectories, skillSearchRoots } from './skills';

type FakeWorld = {
  root: string;
  cwd: string;
  home: string;
  stageSkill: (under: 'cwd' | 'home', subdir: '.agents' | '.claude', name: string) => string;
};

/**
 * Stages a temp cwd and HOME so the resolver's filesystem reads are isolated
 * per test. Each test gets its own `cwd/.agents/skills/` etc. tree to populate
 * as needed.
 */
function makeFakeWorld(): FakeWorld {
  const root = mkdtempSync(join(tmpdir(), 'archon-skills-test-'));
  const cwd = join(root, 'project');
  const home = join(root, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });

  const stageSkill = (
    under: 'cwd' | 'home',
    subdir: '.agents' | '.claude',
    name: string
  ): string => {
    const base = under === 'cwd' ? cwd : home;
    const dir = join(base, subdir, 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `# ${name}\n`);
    return dir;
  };

  return { root, cwd, home, stageSkill };
}

describe('resolveSkillDirectories', () => {
  const originalHome = process.env.HOME;
  let fake: ReturnType<typeof makeFakeWorld>;

  beforeEach(() => {
    fake = makeFakeWorld();
    process.env.HOME = fake.home;
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await removeTempTree(fake.root);
  });

  test('returns empty paths and missing for undefined input', () => {
    expect(resolveSkillDirectories(fake.cwd, undefined)).toEqual({ paths: [], missing: [] });
  });

  test('skips empty strings and non-string entries', () => {
    // Cast through unknown so we can exercise the runtime guard against
    // wonky callers; the type system rules these out at compile time.
    const input = ['', '  ', null, undefined, 42] as unknown as string[];
    expect(resolveSkillDirectories(fake.cwd, input)).toEqual({ paths: [], missing: [] });
  });

  test('reports a missing skill that nothing on disk provides', () => {
    const result = resolveSkillDirectories(fake.cwd, ['nonexistent']);
    expect(result.paths).toEqual([]);
    expect(result.missing).toEqual(['nonexistent']);
  });

  test('resolves a skill staged under cwd/.agents/skills', () => {
    const dir = fake.stageSkill('cwd', '.agents', 'alpha');
    const result = resolveSkillDirectories(fake.cwd, ['alpha']);
    expect(result.paths).toEqual([dir]);
    expect(result.missing).toEqual([]);
  });

  test('falls back to cwd/.claude/skills when .agents misses', () => {
    const dir = fake.stageSkill('cwd', '.claude', 'beta');
    const result = resolveSkillDirectories(fake.cwd, ['beta']);
    expect(result.paths).toEqual([dir]);
    expect(result.missing).toEqual([]);
  });

  test('prefers cwd/.agents over cwd/.claude when the same name exists in both', () => {
    const agentsDir = fake.stageSkill('cwd', '.agents', 'epsilon');
    fake.stageSkill('cwd', '.claude', 'epsilon');
    const result = resolveSkillDirectories(fake.cwd, ['epsilon']);
    expect(result.paths).toEqual([agentsDir]);
    expect(result.missing).toEqual([]);
  });

  test('falls back to home/.agents/skills when both cwd locations miss', () => {
    const dir = fake.stageSkill('home', '.agents', 'gamma');
    const result = resolveSkillDirectories(fake.cwd, ['gamma']);
    expect(result.paths).toEqual([dir]);
    expect(result.missing).toEqual([]);
  });

  test('prefers cwd over home when the same name exists in both', () => {
    const cwdDir = fake.stageSkill('cwd', '.agents', 'delta');
    fake.stageSkill('home', '.agents', 'delta');
    const result = resolveSkillDirectories(fake.cwd, ['delta']);
    expect(result.paths).toEqual([cwdDir]);
    expect(result.missing).toEqual([]);
  });

  test('deduplicates repeated names', () => {
    const dir = fake.stageSkill('cwd', '.agents', 'epsilon');
    const result = resolveSkillDirectories(fake.cwd, ['epsilon', 'epsilon', 'epsilon']);
    expect(result.paths).toEqual([dir]);
    expect(result.missing).toEqual([]);
  });

  test('rejects absolute-path names', () => {
    const result = resolveSkillDirectories(fake.cwd, ['/etc/passwd']);
    expect(result.paths).toEqual([]);
    expect(result.missing).toEqual(['/etc/passwd']);
  });

  test('rejects nested-path names', () => {
    const result = resolveSkillDirectories(fake.cwd, ['foo/bar']);
    expect(result.paths).toEqual([]);
    expect(result.missing).toEqual(['foo/bar']);
  });

  test('rejects parent-traversal names', () => {
    const result = resolveSkillDirectories(fake.cwd, ['..', '../escape']);
    expect(result.paths).toEqual([]);
    expect(result.missing).toEqual(['..', '../escape']);
  });

  test('treats directories without a SKILL.md as missing', () => {
    // Stage the directory itself but omit the SKILL.md file — the resolver
    // requires the marker to consider it a skill.
    const partialDir = join(fake.cwd, '.agents', 'skills', 'zeta');
    mkdirSync(partialDir, { recursive: true });
    const result = resolveSkillDirectories(fake.cwd, ['zeta']);
    expect(result.paths).toEqual([]);
    expect(result.missing).toEqual(['zeta']);
  });
});

describe('parseSettingSources', () => {
  test('returns undefined for a non-array value', () => {
    expect(parseSettingSources(undefined)).toBeUndefined();
    expect(parseSettingSources('project')).toBeUndefined();
  });

  test('keeps recognized entries in order', () => {
    expect(parseSettingSources(['local', 'user', 'project'])).toEqual(['local', 'user', 'project']);
  });

  test('preserves an explicitly empty list', () => {
    expect(parseSettingSources([])).toEqual([]);
  });

  test('drops unrecognized entries, narrowing rather than widening', () => {
    expect(parseSettingSources(['project', 'global', { nope: 1 }])).toEqual(['project']);
    expect(parseSettingSources(['projct'])).toEqual([]);
  });
});

describe('skillSearchRoots', () => {
  const originalHome = process.env.HOME;

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  test('an empty HOME still gives absolute user-global roots', () => {
    process.env.HOME = '';
    const roots = skillSearchRoots('/some/cwd');
    expect(roots.every(root => isAbsolute(root))).toBe(true);
    expect(roots).toContain(join(homedir(), '.agents', 'skills'));
    expect(roots).toContain(join(homedir(), '.claude', 'skills'));
  });
});

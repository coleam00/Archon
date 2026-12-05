import { describe, expect, test } from 'bun:test';
import { shortenText, stripWorktreeCd, type KnownPath, type ShortenedPart } from './run-paths';

// The parent is listed before the nested run dir, so only the longest-first sort puts
// the nested one first.
const known: KnownPath[] = [
  { kind: 'worktree', path: 'C:\\ws\\worktrees\\task-1' },
  { kind: 'artifact_runs', path: 'C:\\ws\\artifacts\\runs' },
  { kind: 'run_artifacts', path: 'C:\\ws\\artifacts\\runs\\0a81' },
  { kind: 'workflow_source', path: '/home/op/.archon/workflow-source/runs/0a81/' },
];

/** Tokens in place, as a reader sees them. */
const shown = (parts: ShortenedPart[]): string =>
  parts.map(p => (typeof p === 'string' ? p : p.token)).join('');
/** The recorded text, as the parts hold it. */
const recorded = (parts: ShortenedPart[]): string =>
  parts.map(p => (typeof p === 'string' ? p : p.path)).join('');

describe('shortenText', () => {
  test.each([
    ['cat "C:/ws/artifacts/runs/0a81/build/issue.md"', 'cat "‹run›/build/issue.md"'],
    ['type C:\\ws\\artifacts\\runs\\0a81\\plan.md', 'type ‹run›\\plan.md'],
    ['cat C:/ws/artifacts/runs/850a/triage.md', 'cat ‹runs›/850a/triage.md'],
    ['ls /home/op/.archon/workflow-source/runs/0a81/bundled', 'ls ‹source›/bundled'],
    ['cd C:/ws/worktrees/task-1;ls', 'cd ‹worktree›;ls'],
    ['C:/ws/worktrees/task-1', '‹worktree›'],
  ])('shortens %s in either slash spelling, the longest path first', (text, expected) => {
    const parts = shortenText(text, known);
    expect(shown(parts)).toBe(expected);
    expect(recorded(parts)).toBe(text);
  });

  test.each([
    'cat C:/ws/worktrees/task-1-old/a.ts',
    'cat D:/elsewhere/C:/ws/worktrees/task-1x',
    'cat /tmp/C:/ws/worktrees/task-1/a.ts',
    'git status',
  ])('leaves %s as it is: a sibling, a longer name, a nested copy or no known path', text => {
    expect(shortenText(text, known)).toEqual([text]);
  });

  test('the token holds the path as the text spelled it, for the hover', () => {
    expect(shortenText('ls C:/ws/worktrees/task-1/src', known)).toEqual([
      'ls ',
      { token: '‹worktree›', path: 'C:/ws/worktrees/task-1' },
      '/src',
    ]);
  });
});

describe('stripWorktreeCd', () => {
  test.each([
    ['cd "C:/ws/worktrees/task-1" && git status', 'git status'],
    ["cd 'C:\\ws\\worktrees\\task-1' && ls", 'ls'],
    ['cd C:/ws/worktrees/task-1 && ls', 'ls'],
  ])('drops the leading cd into the worktree from %s', (command, rest) => {
    expect(stripWorktreeCd(command, known)).toEqual({ command: rest, stripped: true });
  });

  test.each([
    'cd "C:/ws/artifacts/runs/0a81" && ls',
    'cd "C:/ws/worktrees/task-1-old" && ls',
    'git -C "C:/ws/worktrees/task-1" status',
  ])('keeps %s: it does not start in the worktree', command => {
    expect(stripWorktreeCd(command, known)).toEqual({ command, stripped: false });
  });
});

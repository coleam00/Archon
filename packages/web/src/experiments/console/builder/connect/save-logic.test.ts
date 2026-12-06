import { describe, test, expect } from 'bun:test';
import {
  serverErrorToIssues,
  validationToIssues,
  clientIssue,
  errorToIssues,
  blockingErrors,
  isReadOnlySource,
  saveTargetFor,
  renameReasonMessage,
  planRename,
} from './save-logic';
import { makeIssue } from '../model/make-issue';
import { HttpError } from '../../lib/http';
import type { Issue } from '../types';

describe('serverErrorToIssues', () => {
  test('parses apiError JSON into error: detail and tags source:server', () => {
    const err = new HttpError(
      400,
      '/api/workflows/foo',
      JSON.stringify({ error: 'Workflow definition is invalid', detail: 'dangling depends_on' })
    );
    const issues = serverErrorToIssues(err);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.source).toBe('server');
    expect(issues[0]?.severity).toBe('error');
    expect(issues[0]?.message).toBe('Workflow definition is invalid: dangling depends_on');
  });

  test('uses error alone when no detail', () => {
    const err = new HttpError(
      400,
      '/api/workflows/foo',
      JSON.stringify({ error: 'Cannot delete bundled default workflow: foo' })
    );
    expect(serverErrorToIssues(err)[0]?.message).toBe(
      'Cannot delete bundled default workflow: foo'
    );
  });

  test('falls back to the raw snippet when the body is truncated / non-JSON', () => {
    const err = new HttpError(400, '/api/workflows/foo', '{"error":"Workflow definition is inval');
    expect(serverErrorToIssues(err)[0]?.message).toBe('{"error":"Workflow definition is inval');
  });

  test('falls back to a verb-neutral status message when the snippet is empty', () => {
    const err = new HttpError(500, '/api/workflows/foo', '');
    expect(serverErrorToIssues(err)[0]?.message).toBe('API error 500 (/api/workflows/foo)');
  });

  test('empty parsed error field falls back to the raw snippet (not the empty field)', () => {
    const body = JSON.stringify({ error: '', detail: 'internal context' });
    const err = new HttpError(400, '/api/workflows/foo', body);
    expect(serverErrorToIssues(err)[0]?.message).toBe(body);
  });
});

describe('validationToIssues', () => {
  test('keeps each issue on its node, with its severity and hint', () => {
    const issues = validationToIssues({
      valid: false,
      issues: [
        { level: 'error', nodeId: 'run', field: 'command', message: 'not found', hint: 'Add it.' },
        { level: 'warning', field: 'parse_warning', message: 'ignored key' },
      ],
    });
    expect(issues.map(i => [i.severity, i.source, i.path.nodeId, i.message])).toEqual([
      ['error', 'server', 'run', 'not found Add it.'],
      ['warning', 'server', undefined, 'ignored key'],
    ]);
  });

  test('guarantees an error when the server rejects without one (never silent)', () => {
    for (const issues of [
      undefined,
      [],
      [{ level: 'warning' as const, field: 'f', message: 'm' }],
    ]) {
      const mapped = validationToIssues({ valid: false, issues });
      expect(
        mapped.some(i => i.severity === 'error' && i.message.includes('no error details'))
      ).toBe(true);
    }
  });

  test('a valid response with no issues maps to none', () => {
    expect(validationToIssues({ valid: true })).toEqual([]);
  });
});

describe('clientIssue', () => {
  test('mints a client error issue', () => {
    const issue = clientIssue('save.blocked', 'nope');
    expect(issue.source).toBe('client');
    expect(issue.severity).toBe('error');
    expect(issue.rule).toBe('save.blocked');
    expect(issue.message).toBe('nope');
  });
});

describe('errorToIssues', () => {
  test('HttpError delegates to serverErrorToIssues', () => {
    const err = new HttpError(400, '/api/workflows/foo', JSON.stringify({ error: 'bad' }));
    const issues = errorToIssues(err, 'save.failed', 'fallback');
    expect(issues[0]?.source).toBe('server');
    expect(issues[0]?.message).toBe('bad');
  });

  test('generic Error uses e.message and the caller-supplied rule', () => {
    const issues = errorToIssues(new TypeError('Failed to fetch'), 'save.failed', 'unknown');
    expect(issues[0]?.message).toBe('Failed to fetch');
    expect(issues[0]?.rule).toBe('save.failed');
  });

  test('non-Error thrown value uses the fallback string', () => {
    const issues = errorToIssues('string literal', 'save.failed', 'unknown error');
    expect(issues[0]?.message).toBe('unknown error');
  });
});

describe('blockingErrors', () => {
  test('keeps only severity:error', () => {
    const issues: Issue[] = [
      makeIssue({ rule: 'a', severity: 'error', source: 'server', message: 'boom', path: {} }),
      makeIssue({ rule: 'b', severity: 'warning', source: 'server', message: 'meh', path: {} }),
      makeIssue({ rule: 'c', severity: 'info', source: 'server', message: 'fyi', path: {} }),
    ];
    const blocking = blockingErrors(issues);
    expect(blocking).toHaveLength(1);
    expect(blocking[0]?.rule).toBe('a');
  });

  test('empty in → empty out', () => {
    expect(blockingErrors([])).toEqual([]);
  });
});

describe('isReadOnlySource / saveTargetFor', () => {
  test('only bundled and installed are read-only', () => {
    expect(isReadOnlySource('bundled')).toBe(true);
    expect(isReadOnlySource('installed')).toBe(true);
    expect(isReadOnlySource('project')).toBe(false);
    expect(isReadOnlySource('global')).toBe(false);
  });

  test('bundled saves as project override, project stays project, global stays global', () => {
    expect(saveTargetFor('bundled')).toBe('project');
    expect(saveTargetFor('project')).toBe('project');
    expect(saveTargetFor('global')).toBe('global');
    expect(saveTargetFor('installed')).toBe('project');
  });

  // #2578 — the helpers accept `string` precisely so an unrecognised wire value
  // does not silently become read-only / write-to-global. These tests pin that
  // observable contract against the regressions noted in the review (a
  // `source !== 'project' && source !== 'global'` rewrite would make the
  // editor offer Save-as instead of Save; an inverted `saveTargetFor` would
  // write the workflow into `~/.archon/workflows/` instead of the project).
  test('an unrecognised source is editable in place, not read-only (#2578)', () => {
    expect(isReadOnlySource('something-new')).toBe(false);
  });

  test('an unrecognised source saves to project scope, the most permissive target (#2578)', () => {
    expect(saveTargetFor('something-new')).toBe('project');
  });
});

describe('renameReasonMessage', () => {
  test('collision interpolates the target name', () => {
    expect(renameReasonMessage('collision', 'my-flow')).toContain('"my-flow"');
  });
});

describe('planRename', () => {
  test('valid distinct non-colliding rename → ok', () => {
    const plan = planRename({ from: 'old', to: 'new', existingNames: ['old', 'other'] });
    expect(plan).toEqual({ ok: true });
  });

  test('collision against an existing name is blocked', () => {
    const plan = planRename({ from: 'old', to: 'other', existingNames: ['old', 'other'] });
    expect(plan).toEqual({ ok: false, reason: 'collision' });
  });

  test('no-op rename (to === from) is blocked, even when the name is in the list', () => {
    const plan = planRename({ from: 'old', to: 'old', existingNames: ['old', 'other'] });
    expect(plan).toEqual({ ok: false, reason: 'noop' });
  });
});

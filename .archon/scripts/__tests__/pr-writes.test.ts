/**
 * The pack's pull-request writes, through the forge.
 *
 * Fixtures stub these nodes, so only a subprocess run can observe what they
 * actually write, and whether a write that did
 * not read back is reported as a failure rather than a delivery.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DESCRIPTION_SECTION } from '../../workflows/sdlc/.shared/pr';
import { readReviewStamp } from '../../workflows/sdlc/.shared/review-comment';
import { PUBLISHED_REPORT_FILE } from '../../workflows/sdlc/.shared/review-item';
import { trackTempRoots } from './temp-roots';
import {
  PR,
  PR_URL,
  forgeCalls,
  forgeOperation,
  forgeFailure,
  forgePrRecord,
  gitCheckout,
  packScriptRunner,
  type ScriptOptions,
  type ScriptRun,
} from './deliver-checks-harness';

const { runPackScript } = packScriptRunner();
const trackTempRoot = trackTempRoots();

const MARKER = '<!-- archon-review-report -->';
const REPORT = 'Round 1: ready';

const DESCRIPTION = { type: 'archon_artifact', run_id: 'run', path: 'pr-description.md' };
const PREPARED_BODY = { type: 'archon_artifact', run_id: 'run', path: 'pr-body.md' };

interface Target {
  readonly headRepo?: { host: string; path: string };
  readonly head?: string;
  readonly existing?: number | null;
}

/**
 * Run publish-pr in a real checkout whose `upstream` remote is the recorded
 * repository (a local bare repository behind `url.insteadOf`), so the push it makes
 * first lands and reads back. The fake forge reports that pushed commit as the head.
 */
function publishPr(
  options: ScriptOptions & { target?: Target; prepareBody?: boolean; forgeAt?: (head: string) => ScriptOptions['forge'] } = {}
): ScriptRun & { head: string; cwd: string } {
  const { target = {}, prepareBody = true, forgeAt, ...rest } = options;
  const cwd = gitCheckout(trackTempRoot);
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).stdout.trim();
  const run = runPackScript('pr/scripts/publish-pr', {
    ...rest,
    ...(forgeAt ? { forge: forgeAt(head) } : {}),
    cwd,
    tracker: { ...rest.tracker, pr: { headRefOid: head, ...rest.tracker?.pr } },
    inputs: {
      INPUTS_REPO: JSON.stringify(PR.repo),
      INPUTS_HEAD_REPO: JSON.stringify(target.headRepo ?? PR.repo),
      INPUTS_HEAD: target.head ?? 'feature',
      INPUTS_BASE: 'dev',
      // The engine binds a field prepare declared null as empty text.
      INPUTS_EXISTING: target.existing == null ? '' : JSON.stringify(target.existing),
      INPUTS_TITLE: 'A title',
      WORKFLOW_ID: 'run',
      INPUTS_BODY: prepareBody ? JSON.stringify(PREPARED_BODY) : '',
      INPUTS_DRAFT: 'true',
      ...rest.inputs,
    },
    artifacts: { ...(prepareBody ? { [PREPARED_BODY.path]: 'A body' } : {}), ...rest.artifacts },
  });
  return { ...run, head, cwd };
}

describe('publish-pr opens the pull request at most once', () => {
  it('refuses another create while the earlier write is unresolved', () => {
      const result = publishPr({
        artifacts: { 'pr-create-started': JSON.stringify({ repo: PR.repo }) },
        tracker: { noOpenPr: true },
        forge: { kind: 'fake', response: forgeOperation('pr.view', null) },
      });
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('a previous PR create is unresolved');
      expect(result.forge.some(call => call.includes('forge pr.create'))).toBe(false);
    }
  );

  it('reconciles a previously started create when its PR is visible', () => {
      const result = publishPr({
        artifacts: { 'pr-create-started': JSON.stringify({ repo: PR.repo }) },
        tracker: { pr: { headRefName: 'feature' } },
        forgeAt: head => ({
          kind: 'fake',
          response: forgeOperation('pr.view', { pr: forgePrRecord({ head_revision: head }), title: 'A title', body: 'A body' }),
        }),
      });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ number: 42 });
      expect(result.forge.some(call => call.includes('forge pr.create'))).toBe(false);
    }
  );

  it('refuses to open a pull request without a body, leaving no claim', () => {
    const result = publishPr({
      forge: { kind: 'fake', response: forgeOperation('pr.view', null) },
      tracker: { noOpenPr: true, pr: { headRefName: 'feature' } },
      prepareBody: false,
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('prepare wrote no body');
    expect(result.forge.some(call => call.includes('forge pr.create'))).toBe(false);
    expect(existsSync(join(result.artifacts, 'pr-create-started'))).toBe(false);
  });

  it('requires the declared body before creating', () => {
    for (const leftover of ['', 'An old body']) {
      const result = publishPr({
        target: { existing: 42 },
        inputs: { INPUTS_BRANCH: 'selected', INPUTS_BODY: 'null' },
        tracker: { noOpenPr: true },
        forge: { kind: 'fake', response: forgeOperation('pr.view', null) },
        artifacts: { 'pr-body.md': leftover },
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('prepare wrote no body');
      expect(result.forge.some(call => call.includes('forge pr.create'))).toBe(false);
      expect(existsSync(join(result.artifacts, 'pr-create-started'))).toBe(false);
    }
  });

  it('reads the body before claiming a create', () => {
    const result = publishPr({
      prepareBody: false,
      inputs: { INPUTS_BODY: JSON.stringify({ type: 'archon_artifact', run_id: 'run', path: 'pr-body.md' }) },
      tracker: { noOpenPr: true },
      forge: { kind: 'fake', response: forgeOperation('pr.view', null) },
    });
    expect(result.code).not.toBe(0);
    expect(result.forge.some(call => call.includes('forge pr.create'))).toBe(false);
    expect(existsSync(join(result.artifacts, 'pr-create-started'))).toBe(false);
  });

  it('reuses the open pull request for that head instead of opening a second one', () => {
    const result = publishPr({ tracker: { pr: { headRefName: 'feature' } } });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ number: 42 });
    expect(result.stderr).toContain('already has this head');
  });


  it('reports a refused create as a refusal that wrote nothing', () => {
    const result = publishPr({
      forge: {
        kind: 'fake',
        response: [
          forgeOperation('pr.view', null),
          forgeFailure('pr.create', 'refused', 'the base branch does not exist'),
        ],
      },
    });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('refused');
    expect(result.stderr).toContain('the base branch does not exist');
    // Nothing was written, so a retry may create.
    expect(existsSync(join(result.artifacts, 'pr-create-started'))).toBe(false);
  });

  it.each(['outcome_unknown', 'verification_failed'] as const)(
    'keeps the create claim after a %s create so a retry cannot open a duplicate',
    outcome => {
      const result = publishPr({
        forge: {
          kind: 'fake',
          response: [
            forgeOperation('pr.view', null),
            forgeFailure('pr.create', outcome, 'forge plugin timed out'),
          ],
        },
      });
      expect(result.code).not.toBe(0);
      expect(existsSync(join(result.artifacts, 'pr-create-started'))).toBe(true);
    }
  );

  it('reuses the open pull request when the head repository differs only in case', () => {
    const result = publishPr({
      target: { headRepo: { host: PR.repo.host, path: 'Example/Repo' } },
      tracker: { pr: { headRefName: 'feature' } },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('already has this head');
  });

  it('continues the pull request the run was launched onto instead of creating one', () => {
    const result = publishPr({
      target: { existing: 42 },
      prepareBody: false,
      tracker: { pr: { headRefName: 'feature' } },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ number: 42 });
    expect(forgeCalls(result).map(call => call.op)).toEqual(['pr.view']);
  });

  it('refuses before pushing when prepare did not continue the pull request the caller named', () => {
    for (const existing of [null, 41]) {
      const result = publishPr({ target: { existing }, inputs: { INPUTS_PULL_REQUEST: '42' } });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('the caller named pull request 42 to continue');
    }
    const agreed = publishPr({
      target: { existing: 42 },
      inputs: { INPUTS_PULL_REQUEST: '42' },
      tracker: { pr: { headRefName: 'feature' } },
    });
    expect(agreed.code).toBe(0);
    // A caller with no pull request to continue binds null.
    expect(publishPr({ inputs: { INPUTS_PULL_REQUEST: 'null' } }).code).toBe(0);
  });

  it('pushes a continued pull request to its own head, not the branch prepare recorded', () => {
    const result = publishPr({
      target: { existing: 42, head: 'archon/task-local' },
      tracker: { pr: { headRefName: 'feature' } },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ number: 42 });
    expect(remoteHead(result.cwd, 'feature')).toBe(result.head);
    expect(remoteHead(result.cwd, 'archon/task-local')).toBe('');
  });

  it.each(['CLOSED', 'MERGED'] as const)('refuses to push to a continued pull request that is %s', state => {
    const result = publishPr({ target: { existing: 42 }, tracker: { pr: { state } } });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`pull request 42 is ${state.toLowerCase()}; nothing is pushed`);
    expect(remoteHead(result.cwd, 'feature')).toBe('');
  });

  it('opens its own pull request from the caller-named branch when prepare found one on another head', () => {
    const result = publishPr({
      target: { existing: 42 },
      inputs: { INPUTS_BRANCH: 'build/7-an-issue-run12345' },
      tracker: { noOpenPr: true, pr: { headRefName: 'feature' } },
    });
    expect(result.code).toBe(0);
    expect(forgeCalls(result).find(call => call.op === 'pr.create')?.request.head).toBe('build/7-an-issue-run12345');
    expect(remoteHead(result.cwd, 'build/7-an-issue-run12345')).toBe(result.head);
    expect(remoteHead(result.cwd, 'feature')).toBe('');
  });

  it('continues a named pull request on its own head even when the caller also selected a branch', () => {
    const result = publishPr({
      target: { existing: 42 },
      prepareBody: false,
      inputs: { INPUTS_PULL_REQUEST: '42', INPUTS_BRANCH: 'build/7-an-issue-run12345' },
      tracker: { pr: { headRefName: 'feature' } },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ number: 42 });
    expect(remoteHead(result.cwd, 'feature')).toBe(result.head);
    expect(remoteHead(result.cwd, 'build/7-an-issue-run12345')).toBe('');
  });

});

const { start: START, end: END } = DESCRIPTION_SECTION;

/** publish-pr continuing pull request 42, with a prepared description section. */
function publishSection(options: Parameters<typeof publishPr>[0] & { live?: string; allowed?: boolean } = {}) {
  const { live = 'Written by hand.', allowed = true, ...rest } = options;
  return publishPr({
    target: { existing: 42 },
    prepareBody: false,
    ...rest,
    tracker: { ...rest.tracker, pr: { headRefName: 'feature', body: live, ...rest.tracker?.pr } },
    inputs: {
      INPUTS_DESCRIPTION: JSON.stringify(DESCRIPTION),
      ...(allowed ? { INPUTS_PUBLISH_DESCRIPTION: 'true' } : {}),
      ...rest.inputs,
    },
    artifacts: { [DESCRIPTION.path]: '| case | ms |\n| --- | --- |\n| a | 12 |\n', ...rest.artifacts },
  });
}

describe('publish-pr writes the description section a delivery round prepared', () => {
  it('appends the section to a hand-written description and reads it back', () => {
    const result = publishSection();
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ number: 42, head_revision: result.head });
    expect(result.bodies).toEqual([`Written by hand.\n\n${START}\n| case | ms |\n| --- | --- |\n| a | 12 |\n\n${END}\n`]);
  });

  it('writes the section for the pushed commit while the forge still reports the previous head', () => {
    const result = publishSection({ tracker: { pr: { headRefOid: 'previous' } } });
    expect({ code: result.code, stderr: result.stderr }).toMatchObject({ code: 0 });
    expect(forgeCalls(result).find(call => call.op === 'pr.edit')?.request.headRevision).toBe(result.head);
  });

  it('preserves fenced and inline marker examples', () => {
    const live = `Author text.  \n\n\`\`\`md\n${START}\nexample\n${END}\n\`\`\`\nInline: \`${START}\` and \`${END}\`.  \n\n`;
    const result = publishSection({
      live,
      forgeAt: head => ({ kind: 'fake', response: [
        forgeOperation('pr.view', { pr: forgePrRecord({ head_revision: head }), title: 'A title', body: live }),
        forgeOperation('pr.view', { pr: forgePrRecord({ head_revision: head }), title: 'A title', body: live }),
        forgeOperation('pr.edit', {
          target: PR,
          outcome: 'applied',
          changed: true,
          pr: forgePrRecord({ head_revision: head }),
          titleDigest: 'sha256:title',
          bodyDigest: 'sha256:body',
        }),
      ] }),
    });
    expect({ code: result.code, stderr: result.stderr }).toMatchObject({ code: 0 });
    const body = JSON.parse(result.forgeRequests.at(-1) ?? '{}').body;
    expect(body).toBe(`${live}${START}\n| case | ms |\n| --- | --- |\n| a | 12 |\n\n${END}\n`);
  });

  it.each(['```'])(
    'refuses a composed pair swallowed by an unclosed %s in either ingress', opening => {
      for (const options of [
        { artifacts: { [DESCRIPTION.path]: `${opening}\nunfinished` } },
        { live: `Author text.\n\n${opening}\nunfinished` },
      ]) {
        const result = publishSection(options);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain('composed description');
        expect(result.bodies).toEqual([]);
      }
    }
  );

  // Elevate #78 / software-factory#43: a round's description quoted a marker while
  // describing the factory's own PR mechanics, and the refusal came before the push, so
  // the round's commits died with the abandoned worktree.
  it.each([START, END, `${START}\nnested\n${END}`, `How rounds publish:\n\n${START}\n\nthen the evidence.`])(
    'pushes first and escapes reserved markers written outside Markdown code: %s', section => {
      const result = publishSection({ artifacts: { [DESCRIPTION.path]: section } });
      expect({ code: result.code, stderr: result.stderr }).toMatchObject({ code: 0 });
      expect(remoteHead(result.cwd, 'feature')).toBe(result.head);
      expect(result.stderr).toContain('escaped');
      const [body] = result.bodies;
      expect(body).toBeDefined();
      // Exactly one structural pair: the one publish-pr wrote around the section.
      expect(body?.split(START).length).toBe(2);
      expect(body?.split(END).length).toBe(2);
      expect(body).toContain('&lt;!-- ');
    }
  );

  it('keeps the push when the prepared section cannot be composed, naming the pull request', () => {
    const result = publishSection({ artifacts: { [DESCRIPTION.path]: '```\nunfinished' } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`pushed and published ${PR_URL}`);
    expect(result.stderr).toContain('composed description');
    expect(remoteHead(result.cwd, 'feature')).toBe(result.head);
    expect(result.bodies).toEqual([]);
  });

  it('keeps the push when the prepared section is empty', () => {
    const result = publishSection({ artifacts: { [DESCRIPTION.path]: '  \n' } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('empty pr-description.md');
    expect(remoteHead(result.cwd, 'feature')).toBe(result.head);
  });

  it('publishes and reads back the section when creating a pull request', () => {
    const result = publishSection({ target: { existing: null }, prepareBody: true, tracker: { noOpenPr: true } });
    expect({ code: result.code, stderr: result.stderr }).toMatchObject({ code: 0 });
    expect(forgeCalls(result).map(call => call.op)).toContain('pr.create');
    expect(result.bodies).toEqual([`A body\n\n${START}\n| case | ms |\n| --- | --- |\n| a | 12 |\n\n${END}\n`]);
  });

  it('keeps a created PR in the failure report when its description edit fails', () => {
    const result = publishSection({ target: { existing: null }, prepareBody: true, tracker: { noOpenPr: true },
      forgeAt: head => ({ kind: 'fake', response: [
        forgeOperation('pr.view', null),
        forgeOperation('pr.create', { target: PR.repo, outcome: 'applied', changed: true, pr: forgePrRecord({ head_revision: head }) }),
        forgeOperation('pr.view', { pr: forgePrRecord({ head_revision: head }), title: 'A title', body: 'A body' }),
        forgeFailure('pr.edit', 'refused', 'edit unavailable'),
      ] }),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('edit unavailable');
    const report = runPackScript('.shared/scripts/report', {
      inputs: { INPUTS_FLAG: 'ready', INPUTS_OUTCOME: 'null', INPUTS_PULL_REQUESTS: '[]' },
      artifacts: { 'pr-create-started': readFileSync(join(result.artifacts, 'pr-create-started'), 'utf8') },
    });
    expect(JSON.parse(report.stdout)).toMatchObject({ ready: false, reason: 'failed', pr_url: PR_URL });
  });

  it('replaces only the content between its markers', () => {
    const result = publishSection({ live: `Before.\n\n${START}\nold\n${END}\n\nAfter.` });
    expect(result.code).toBe(0);
    expect(result.bodies).toEqual([`Before.\n\n${START}\n| case | ms |\n| --- | --- |\n| a | 12 |\n\n${END}\n\nAfter.`]);
  });

  it('writes nothing when the section is already current', () => {
    const result = publishSection({ live: `Before.\n\n${START}\n| case | ms |\n| --- | --- |\n| a | 12 |\n\n${END}\n` });
    expect(result.code).toBe(0);
    expect(result.bodies).toEqual([]);
  });

  it('refuses a prepared section before pushing when the caller did not allow one', () => {
    const result = publishSection({ allowed: false });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('the caller did not allow publishing one');
    expect(remoteHead(result.cwd, 'feature')).toBe('');
    expect(result.bodies).toEqual([]);
  });

  it('refuses rather than guessing at an unpaired marker', () => {
    const result = publishSection({ live: `Before.\n\n${START}\nold` });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('unpaired or repeated archon-delivery-description marker');
    expect(result.bodies).toEqual([]);
  });
});

/** The commit the `upstream` remote holds for a branch, or empty when it has none. */
function remoteHead(cwd: string, branch: string): string {
  const remote = spawnSync('git', ['ls-remote', 'upstream', `refs/heads/${branch}`], { cwd, encoding: 'utf8' });
  return remote.stdout.trim().split(/\s/)[0] ?? '';
}

function publishReview(options: ScriptOptions = {}): ScriptRun {
  return runPackScript('review/scripts/publish-review', {
    ...options,
    inputs: {
      INPUTS_PR: JSON.stringify(PR),
      INPUTS_REPORT: '{ARTIFACTS}/review/report.md',
      INPUTS_HEAD: REVIEWED,
      ARCHON_NODE_EXECUTION: atCommit(REVIEWED),
      INPUTS_READY: 'true',
      INPUTS_ACTION: 'none',
      INPUTS_SUMMARY: 'stub: nothing open',
      INPUTS_REPORT_POINTER: JSON.stringify({
        type: 'archon_artifact',
        run_id: 'fixture-run',
        path: 'review/report.md',
      }),
      INPUTS_DISCOVERIES: '[]',
      INPUTS_CONTRACT_LEFT: '["acceptance: the console shows it"]',
      ...options.inputs,
    },
    artifacts: { 'review-report.md': REPORT, ...options.artifacts },
  });
}

/** The PR head the fake forge reports, and so the commit a passing round reviewed. */
const REVIEWED = 'deadbeef';

function atCommit(commit: string): string {
  return JSON.stringify({ attempt: { checkoutStart: { kind: 'git', commit } } });
}

const prView = forgeOperation('pr.view', { pr: forgePrRecord(), title: 'A title', body: 'A body' });

describe('publish-review keeps one canonical comment per pull request', () => {
  const report = { INPUTS_REPORT: '{ARTIFACTS}/review-report.md' };

  it('creates the marked comment on the first round and edits it on the next', () => {
    const first = publishReview({ inputs: report });
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({
      ready: true,
      action: 'none',
      contract_left: ['acceptance: the console shows it'],
    });
    expect(first.comments).toEqual([
      { issue: 42, body: `${MARKER}\nReviewed commit: \`${REVIEWED}\`\nVerdict: ready\nContract: open\n\n${REPORT}\n\n## Discoveries\n\nNone.\n` },
    ]);
    // The merge gate's reader takes the reviewed commit and the verdict from what was written.
    expect(readReviewStamp(first.comments[0]?.body ?? '')).toMatchObject({ reviewed: REVIEWED, ready: true, contract: 'open' });

    const second = publishReview({
      inputs: report,
      tracker: { comments: [{ id: 5, body: `${MARKER}\nRound 1: ready\n` }] },
    });
    expect(second.code).toBe(0);
    expect(forgeCalls(second).filter(call => call.op === 'comment.upsert').map(call => call.request.marker)).toEqual([MARKER]);
  });

  it('publishes nothing for a working-diff review and still reports the verdict', () => {
    const result = publishReview({ inputs: { ...report, INPUTS_PR: 'null' } });
    expect(result.code).toBe(0);
    expect(result.forge).toEqual([]);
    expect(JSON.parse(result.stdout)).toMatchObject({ ready: true, action: 'none' });
  });

  // Delivery hands the review its verified record as the scope. The scope agent's
  // declaration is then a restatement, not the authority: a wrong or empty one must
  // not move the comment or silently skip it.
  it.each([
    ['declares no pull request', 'null'],
    ['names another pull request', JSON.stringify({ ...PR, number: 43 })],
  ])('comments on the pull request delivery recorded when the scope %s', (_label, declared) => {
    const result = publishReview({
      inputs: { ...report, INPUTS_SCOPE: JSON.stringify(PR), INPUTS_PR: declared },
    });
    expect(result.code).toBe(0);
    expect(result.comments.map(comment => comment.issue)).toEqual([42]);
  });

  // Only a complete stamp lets a merge close the issue.
  it('stamps a review that left nothing open as complete', () => {
    const complete = publishReview({ inputs: { ...report, INPUTS_CONTRACT_LEFT: '[]' } });
    expect(complete.code).toBe(0);
    expect(complete.comments[0]?.body.split('\n')[3]).toBe('Contract: complete');
  });

  it('reports an unknown comment outcome without claiming the review was published', () => {
    const result = publishReview({
      inputs: report,
      forge: {
        kind: 'fake',
        response: [prView, forgeFailure('comment.upsert', 'outcome_unknown', 'forge plugin timed out')],
      },
    });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('outcome_unknown');
  });

  // The settled records, not the report's text, are the public list: verification
  // adds a discovery after the report was written.
  it('lists each settled discovery on the comment', () => {
    const discovery = {
      title: 'R1 predates this change',
      claim: 'The parser drops a trailing newline.',
      evidence: ['src/a.ts:3'],
      relation: 'unrelated',
      source_nodes: ['code', 'verify'],
    };
    const result = publishReview({ inputs: { ...report, INPUTS_DISCOVERIES: JSON.stringify([discovery]) } });
    expect(result.code).toBe(0);
    const body = result.comments[0]?.body ?? '';
    expect(body).toContain('- **R1 predates this change** (`unrelated`): The parser drops a trailing newline.\n  - src/a.ts:3');
    expect(body).not.toContain('None.');
  });

  // A discovery's citation is checked where the verdict settles: an unreadable one
  // refuses settle, so no settled verdict is left that publication would then refuse.
  it.each([
    ['a relative citation is published', 'src/a.ts:3', true],
    ['an absolute citation refuses settle', '/home/someone/repo/src/a.ts:3', false],
  ])('settle then publish: %s', (_label, citation, published) => {
    const finding = { id: 'R1', severity: 'blocking', sources: ['code'], claim: 'R1 is wrong', status: 'open', round: 1, action: 'correct', evidence: [citation] };
    const vote = { id: 'R1', real: true, belongs: false, reason: 'R1 is the same at the base' };
    const settled = runPackScript('review/scripts/settle-review', {
      inputs: {
        INPUTS_READY: 'false',
        INPUTS_ACTION: 'correct',
        INPUTS_SUMMARY: 'stub',
        INPUTS_REPORT_POINTER: JSON.stringify({ type: 'archon_artifact', run_id: 'run', path: 'review/report.md' }),
        INPUTS_DISCOVERIES: '[]',
        INPUTS_CONTRACT_LEFT: '[]',
        INPUTS_COVERAGE_GAPS: '[]',
      },
      artifacts: {
        'review/findings.json': JSON.stringify([finding]),
        'review/report.md': REPORT,
        'review/verify-1.json': JSON.stringify([vote]),
        'review/verify-2.json': JSON.stringify([vote]),
      },
    });
    if (!published) {
      expect(settled.code).not.toBe(0);
      expect(settled.stderr).toContain(citation);
      return;
    }
    expect(settled.code).toBe(0);
    const verdict = JSON.parse(settled.stdout) as { discoveries: unknown[] };
    const result = publishReview({ inputs: { ...report, INPUTS_DISCOVERIES: JSON.stringify(verdict.discoveries) } });
    expect(result.code).toBe(0);
    expect(forgeCalls(result).filter(call => call.op === 'comment.upsert')).toHaveLength(1);
    expect(result.comments[0]?.body).toContain(`  - ${citation}`);
  });

  // A comment is public: a report citing a host path is refused before any write.
  // Each case runs in a checkout outside the artifacts tree, so one guard cannot
  // stand in for the other.
  it.each([
    ["the run's artifacts directory", (_checkout: string) => '{ARTIFACTS}/discoveries.md'],
    ['the checkout', (checkout: string) => `${join(checkout, 'src', 'a.ts')}:3`],
  ])('refuses a report that names %s, without writing a comment', (name, cited) => {
    const checkout = trackTempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-review-checkout-'))));
    const result = publishReview({
      cwd: checkout,
      inputs: report,
      artifacts: { 'review-report.md': `${REPORT}\n\nEvidence: ${cited(checkout)}` },
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`(${name}: `);
    expect(forgeCalls(result).filter(call => call.op === 'comment.upsert')).toEqual([]);
  });
});

// A forge that fails a request it may answer the next time (a gateway timeout, a
// rate limit) must not end a run that has done hours of work. The repeat starts
// from the marker read, so a first attempt that landed is found when the next
// listing shows it; a listing that lags behind it lets the repeat post again.
// A round's verdict goes public only about the commit it reviewed. The stale case
// is a pull-request record whose head revision was captured when the PR opened:
// a report about that commit must not stand as the verdict on the PR's head.
describe('publish-review publishes a verdict only about the head it reviewed', () => {
  const report = { INPUTS_REPORT: '{ARTIFACTS}/review-report.md' };
  const STALE = 'stale0000';

  it('keeps the published report, its findings and the reviewed commit together for a later review to continue from', () => {
    // The report where the review workflow writes it, so the set lands where delivery's next round reads it.
    const result = publishReview({ artifacts: { 'review/report.md': REPORT, 'review/findings.json': '[]' } });
    expect(result.code).toBe(0);
    const set = dirname(join(result.artifacts, PUBLISHED_REPORT_FILE));
    // The kept report is what the comment shows: a later round continues only from that.
    expect(readFileSync(join(set, 'report.md'), 'utf8')).toBe(readReviewStamp(result.comments[0]?.body ?? '')?.report ?? '');
    expect(readFileSync(join(set, 'report.md'), 'utf8')).toStartWith(REPORT);
    expect(readFileSync(join(set, 'findings.json'), 'utf8')).toBe('[]');
    expect(readFileSync(join(set, 'reviewed-head'), 'utf8').trim()).toBe(REVIEWED);
  });

  it('refuses a round that reviewed a commit the pull request no longer carries', () => {
    const result = publishReview({
      inputs: {
        ...report,
        INPUTS_SCOPE: JSON.stringify(PR),
        INPUTS_HEAD: STALE,
        ARCHON_NODE_EXECUTION: atCommit(STALE),
      },
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`this round reviewed ${STALE}, but`);
    expect(result.stderr).toContain(`is at ${REVIEWED}`);
    expect(result.comments).toEqual([]);
    expect(existsSync(join(result.artifacts, 'published'))).toBe(false);
  });

  it('refuses when the checkout moved after the round fixed its commit', () => {
    const result = publishReview({
      inputs: { ...report, ARCHON_NODE_EXECUTION: atCommit('moved0000') },
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`reviewed ${REVIEWED}, but the checkout is now at moved0000`);
    expect(result.comments).toEqual([]);
  });
});


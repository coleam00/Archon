import { afterEach, describe, expect, test } from 'bun:test';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { RailForgeCounts } from '../components/ProjectRail';
import { ProjectViewTabs } from '../components/ProjectViewTabs';
import type { ForgeOverview, ForgeProject } from '../lib/project-forge';
import { takeRerun } from '../lib/rerun';
import type { Project } from '../primitives/project';
import type { ProjectForge } from '../skills/forge';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';
import { ForgePage } from './ForgePage';

const PROJECT: Project = {
  id: 'p1',
  name: 'Archon',
  path: '/work/archon',
  defaultBranch: 'dev',
  repositoryUrl: 'https://forge.example/acme/archon.git',
  lastSyncedAt: null,
  kind: 'repo',
  itemPacks: [],
  duplicateOf: null,
  problem: null,
};
const WEB = 'https://forge.example/acme/archon';

afterEach(() => {
  invalidate('project');
});

const item = (kind: 'issue' | 'pr', number: number, facts: object = {}) => ({
  ref: { repo: { host: 'forge.example', path: 'acme/archon' }, number },
  kind,
  url: `${WEB}/${kind === 'pr' ? 'pull' : 'issues'}/${String(number)}`,
  state: 'open' as const,
  title: `Item ${String(number)}`,
  updatedAt: '2026-11-26T12:00:00Z',
  author: { host: 'forge.example', id: '7', login: 'octo' },
  labels: ['factory'],
  ...facts,
});

function overview(facts: Partial<ForgeOverview> = {}): ForgeOverview {
  return {
    repo: { host: 'forge.example', path: 'acme/archon' },
    since: '2026-11-20T12:00:00.000Z',
    url: WEB,
    name: 'acme/archon',
    description: 'A workflow engine',
    stars: 24019,
    forks: 3543,
    default_branch: 'dev',
    latest_release: { name: 'v0.16.1', url: `${WEB}/releases/v0.16.1` },
    actor: { login: 'octo' },
    stats: {
      issues_open: { count: 217, url: `${WEB}/issues?q=open` },
      issues_unlabeled: { count: 151, url: `${WEB}/issues?q=unlabeled` },
      issues_bugs: { count: 5, url: `${WEB}/issues?q=bugs` },
      issues_assigned_to_actor: { count: 1, url: `${WEB}/issues?q=assigned` },
      prs_open: { count: 30, url: `${WEB}/pulls?q=open` },
      prs_draft: { count: 14, url: `${WEB}/pulls?q=draft` },
      prs_review_requested_from_actor: { count: 0, url: `${WEB}/pulls?q=review` },
      prs_merged_since: { count: 193, url: `${WEB}/pulls?q=merged` },
      issues_closed_since: { count: 208, url: `${WEB}/issues?q=closed` },
    },
    pull_requests: [item('pr', 6438, { is_draft: true })],
    issues: [item('issue', 6447)],
    ...facts,
  };
}

function forge(name: string, value: ForgeOverview = overview()): ForgeProject {
  return {
    kind: 'forge',
    forge: { name },
    repo: { host: 'forge.example', path: 'acme/archon' },
    plugin: { name: name.toLowerCase(), version: '1' },
    overview: { status: 'ok', syncedAt: '2026-11-27T12:00:00.000Z', value },
  };
}

function render(data: ProjectForge | undefined, element: ReactElement = <ForgePage />): string {
  set(K.project(PROJECT.id), PROJECT);
  if (data === undefined) invalidate(K.projectForge(PROJECT.id));
  else set(K.projectForge(PROJECT.id), data);
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[`/console/p/${PROJECT.id}/forge`]}>
      <Routes>
        <Route path="console/p/:projectId/forge" element={element} />
      </Routes>
    </MemoryRouter>
  );
}

/** The markup inside the link to `href`, which holds no other link. */
function card(html: string, href: string): string {
  const start = html.indexOf(`<a href="${href.replaceAll('&', '&amp;')}"`);
  if (start < 0) throw new Error(`no link to ${href}`);
  return html.slice(start, html.indexOf('</a>', start));
}

describe('the forge tab', () => {
  test('the tab, the repository link and the button are named after the forge', () => {
    const github = render(forge('GitHub'));
    expect(github).toContain('href="/console/p/p1/forge"');
    expect(github).toContain('GitHub');
    expect(github).toContain('Open on GitHub');
    // The header link: repository name and default branch, to the repository's page.
    expect(github).toContain(`href="${WEB}"`);
    expect(github).toContain('· dev');
    // The pill counts open issues and open pull requests together.
    expect(github).toContain('>247<');
    expect(github).toContain('waiting on GitHub');
    expect(github).toContain('· github 1');
    // The header's bright border; borders.browser.test.tsx proves the class draws that colour.
    const header = /class="([^"]*bg-\[image:var\(--brand-gradient-soft\)\][^"]*)"/.exec(github);
    expect(header?.[1].split(' ')).toContain('border-border-bright');

    const gitlab = render(forge('GitLab'));
    expect(gitlab).toContain('Open on GitLab');
    expect(gitlab).toContain('waiting on GitLab');
    expect(gitlab).not.toContain('GitHub');
  });

  test('each attention card opens its list, and a zero count is still a card', () => {
    const html = render(forge('GitHub'));
    expect(html).toContain('The lists that need someone, @octo first.');
    expect(card(html, `${WEB}/issues?q=assigned`)).toContain('Assigned to you');
    expect(card(html, `${WEB}/issues?q=bugs`)).toContain('Open bugs');
    // 151 of 217 open issues carry no label.
    expect(card(html, `${WEB}/issues?q=unlabeled`)).toContain('70% of open');
    // Nobody asked @octo for a review: the card shows 0, says so, and still opens that list.
    const review = card(html, `${WEB}/pulls?q=review`);
    expect(review).toContain('>0<');
    expect(review).toContain('No pull/merge request is waiting on your review.');

    const asked = render(
      forge('GitHub', {
        ...overview(),
        stats: { prs_review_requested_from_actor: { count: 3, url: `${WEB}/pulls?q=review` } },
      })
    );
    expect(card(asked, `${WEB}/pulls?q=review`)).toContain('>3<');
    expect(asked).not.toContain('No pull/merge request is waiting on your review.');
  });

  test('a stat or fact the forge lacks is hidden, not shown as zero', () => {
    const { stars: _stars, latest_release: _release, stats, ...facts } = overview();
    const {
      prs_draft: _drafts,
      prs_review_requested_from_actor: _review,
      issues_bugs: _bugs,
      ...reported
    } = stats;
    const html = render(forge('Gitea', { ...facts, stats: reported }));
    for (const hidden of ['Drafts', 'Review requested', 'Open bugs', 'stars', 'latest', 'release'])
      expect(html).not.toContain(hidden);
    expect(html).toContain('3.5k');
    expect(html).toContain('title="Default branch"');
    // The cards and boxes still show the stats the forge does report.
    expect(html).toContain('Assigned to you');
    expect(html).toContain('Open now');

    const noRecent = render(
      forge('Gitea', {
        ...overview(),
        forks: undefined,
        default_branch: undefined,
        stats: {
          issues_open: { count: 2, url: `${WEB}/issues` },
          issues_unlabeled: { count: 1, url: `${WEB}/issues?q=unlabeled` },
        },
        pull_requests: undefined,
      })
    );
    expect(noRecent).not.toContain('Last 7 days');
    expect(noRecent).not.toContain('forks');
    expect(noRecent).not.toContain('title="Default branch"');
    // No pull request list: no segment for it, and the feed holds the issues.
    expect(noRecent).not.toContain('Pull/merge requests');
    expect(noRecent).toContain('>Issues 2</button>');
    expect(noRecent).toContain('Item 6447');
    expect(card(noRecent, `${WEB}/issues?q=unlabeled`)).toContain('50% of open');

    const noOpenCount = render(
      forge('Gitea', {
        ...overview(),
        stats: { issues_unlabeled: { count: 151, url: `${WEB}/issues?q=unlabeled` } },
      })
    );
    expect(card(noOpenCount, `${WEB}/issues?q=unlabeled`)).toContain('>151<');
    expect(noOpenCount).not.toContain('% of open');
    // The segments stay, without counts the forge does not report.
    expect(noOpenCount).toContain('>Pull/merge requests</button>');
    expect(noOpenCount).toContain('>Issues</button>');
  });

  test('the bar caption shows only while a bar has something finished to show', () => {
    const caption = 'Bar: share of each week&#x27;s work finished';
    expect(render(forge('GitHub'))).toContain(caption);

    // Nothing merged and no closed-issue count: the box keeps its row, the caption goes.
    const quiet = render(
      forge('GitLab', {
        ...overview(),
        stats: {
          prs_open: { count: 2, url: `${WEB}/merge_requests` },
          prs_merged_since: { count: 0, url: `${WEB}/merge_requests?state=merged` },
        },
      })
    );
    expect(quiet).toContain('Pull/merge requests merged');
    expect(quiet).not.toContain('Issues closed');
    expect(quiet).not.toContain(caption);
  });

  test('the header chips show the facts the forge reports, and a repository without a release says so', () => {
    const html = render(forge('GitHub'));
    expect(html).toContain('24k');
    expect(html).toContain('3.5k');
    expect(html).toContain(`href="${WEB}/releases/v0.16.1"`);
    expect(html).toContain('v0.16.1');
    expect(html).not.toContain('No release yet');

    const unreleased = render(forge('GitHub', { ...overview(), latest_release: null }));
    expect(unreleased).toContain('No release yet');
    expect(unreleased).not.toContain('/releases/');
  });

  test('the feed lists pull requests and issues together, the newest update first', () => {
    const html = render(
      forge('GitHub', {
        ...overview(),
        pull_requests: [
          item('pr', 1, { updatedAt: '2026-11-26T09:00:00Z' }),
          item('pr', 2, { updatedAt: '2026-11-26T15:00:00Z' }),
        ],
        issues: [item('issue', 3, { updatedAt: '2026-11-26T12:00:00Z' })],
      })
    );
    const order = ['Item 2', 'Item 3', 'Item 1'].map(title => html.indexOf(`>${title}</a>`));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain('>Pull/merge requests 30</button>');
    expect(html).toContain('>Issues 217</button>');
  });

  test('a list the forge did not send is never read as empty, and no cards means no card heading', () => {
    const html = render(
      forge('Gitea', {
        ...overview(),
        stats: { issues_open: { count: 4, url: `${WEB}/issues` } },
        pull_requests: [],
        issues: undefined,
      })
    );
    expect(html).not.toContain('None open');
    expect(html).toContain('No open pull/merge requests.');
    expect(html).toContain('The forge did not send its open issues, so they are not listed.');
    expect(html).not.toContain('What&#x27;s waiting on');
    expect(html).not.toContain('Each card opens that exact list');

    const bothEmpty = render(forge('Gitea', { ...overview(), pull_requests: [], issues: [] }));
    expect(bothEmpty).toContain('No open pull/merge requests or issues.');
    expect(bothEmpty).not.toContain('did not send');
    expect(bothEmpty).toContain('What&#x27;s waiting on Gitea');
  });

  test('a project with no forge has no tab, no repository link and no rail counts', () => {
    const tabs = render({ kind: 'none' }, <ProjectViewTabs projectId="p1" active="runs" />);
    expect(tabs).toContain('href="/console/p/p1/chat"');
    expect(tabs).not.toContain('/forge');
    // The repository link is the row's only link that leaves the console.
    expect(tabs).not.toContain('target="_blank"');
    expect(render({ kind: 'none' }, <RailForgeCounts projectId="p1" />)).toBe('');
    // Following an old link to the tab leaves it rather than showing an error.
    expect(render({ kind: 'none' })).toBe('');
  });

  test('the rail counts link to the open issue and pull request lists', () => {
    const html = render(forge('GitHub'), <RailForgeCounts projectId="p1" />);
    expect(html).toContain(`href="${WEB}/issues?q=open"`);
    expect(html).toContain('217 issues');
    expect(html).toContain(`href="${WEB}/pulls?q=open"`);
    expect(html).toContain('30 PRs/MRs');
  });

  test('every row starts a run on its item and leaves the workflow to the operator', () => {
    const html = render(forge('GitHub'));
    const links = [...html.matchAll(/<a ([^>]*)>(?:(?!<\/a>).)*Start a run<\/a>/g)].map(
      ([, attrs = '']) => {
        const attr = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(attrs)?.[1] ?? '';
        const [path = '', query = ''] = attr('href').replaceAll('&amp;', '&').split('?');
        // `takeRerun` is what the draft run card reads to expand and fill itself.
        return {
          label: attr('aria-label'),
          path,
          rerun: takeRerun(new URLSearchParams(query))?.rerun,
        };
      }
    );
    expect(links).toEqual([
      {
        label: 'Start a run on #6438',
        path: '/console/p/p1',
        rerun: { workflow: null, message: `${WEB}/pull/6438`, inputs: {} },
      },
      {
        label: 'Start a run on #6447',
        path: '/console/p/p1',
        rerun: { workflow: null, message: `${WEB}/issues/6447`, inputs: {} },
      },
    ]);
    expect(html).not.toContain('workflow=');
    expect(html).not.toContain('archon-');
  });

  test('the forge page shows its own tab while the forge is still being read', () => {
    expect(render(undefined)).toContain('href="/console/p/p1/forge"');
    const runs = render(undefined, <ProjectViewTabs projectId="p1" active="runs" />);
    expect(runs).not.toContain('/forge');
  });

  test('a failed read says why and how to fix it, with no tiles', () => {
    const failed: ProjectForge = {
      ...forge('GitHub'),
      overview: {
        status: 'failed',
        error: { kind: 'no_credential', message: 'No credential for github.com.' },
        remedy: 'Set GH_TOKEN.',
      },
    };
    const html = render(failed);
    expect(html).toContain('GitHub could not be read (no_credential)');
    expect(html).toContain('No credential for github.com.');
    expect(html).toContain('Set GH_TOKEN.');
    expect(html).toContain('Try again');
    expect(html).not.toContain('Open on GitHub');
    expect(html).not.toContain('Issues');
    // The tab stays, without a count; the header names the repository without a link.
    expect(html).toContain('href="/console/p/p1/forge"');
    expect(html).toContain('forge.example/acme/archon');

    const unresolved = render({
      kind: 'unresolved',
      error: { kind: 'process_failed', message: 'The forge plugin could not be run.' },
    });
    expect(unresolved).toContain('could not tell which forge serves this project (process_failed)');
    expect(unresolved).toContain('Try again');
  });
});

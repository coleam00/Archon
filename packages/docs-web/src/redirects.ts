// Preserve old entry bookmarks without claiming that an author republished their pack.
// The former listing redirects to the GitHub topic index.
const retiredRegistrySlugs = [
  'archon-piv-loop',
  'archon-fix-github-issue',
  'archon-comprehensive-pr-review',
  'archon-ralph-dag',
  'video-generic',
  'archon-idea-to-wo',
  'archon-smart-mr-review',
  'archon-resolve-mr-conflicts',
  'archon-comprehensive-mr-review',
  'piv-system-evolution',
  'harness-score',
  'pocock-skills-workflow-family',
  'token-max-site-factory',
  'image-node-factory',
];
const retiredRegistryRedirects = Object.fromEntries(
  retiredRegistrySlugs.map(slug => [
    `/workflows/${slug}/`,
    '/guides/workflow-packs/#use-a-pack-someone-published',
  ])
);

const CONTRIBUTING = 'https://github.com/coleam00/Archon/blob/dev/CONTRIBUTING.md';

// Pages that were folded into another one. Released binaries, bookmarks and search results still
// use these addresses.
const foldedPageRedirects = {
  '/book/': '/getting-started/why-archon/',
  '/book/what-is-archon/': '/getting-started/why-archon/',
  '/book/first-five-minutes/': '/getting-started/quick-start/',
  '/book/how-it-works/': '/guides/items-and-stages/',
  '/book/essential-workflows/': '/guides/items-and-stages/',
  '/book/isolation/': '/guides/worktrees/',
  '/book/first-command/': '/getting-started/first-workflow/',
  '/book/first-workflow/': '/getting-started/first-workflow/',
  '/book/dag-workflows/': '/reference/workflow-language/',
  '/book/hooks-and-quality/': '/guides/agent-nodes/#return-a-fixed-answer-from-a-hook',
  '/book/quick-reference/': '/reference/cli/',
  '/getting-started/what-archon-is-not/': '/getting-started/why-archon/',
  '/getting-started/concepts/': '/getting-started/why-archon/',
  '/getting-started/overview/': '/getting-started/quick-start/',
  '/getting-started/configuration/': '/reference/configuration/',
  '/getting-started/ai-assistants/': '/getting-started/credentials/',
  '/getting-started/sdlc-factory/': '/guides/items-and-stages/',
  '/guides/': '/guides/start-a-run/',
  '/guides/authoring-workflows/': '/reference/workflow-language/',
  '/guides/attention-queue/': '/getting-started/operate/',
  '/guides/workflow-triggers/': '/guides/triggers/',
  '/guides/proactive-workflows/': '/guides/event-sources/',
  '/guides/attention-skill-files/': '/guides/mcp-connector/',
  '/guides/approval-nodes/': '/guides/waits/',
  '/guides/hooks/': '/guides/agent-nodes/#return-a-fixed-answer-from-a-hook',
  '/guides/mcp-servers/': '/guides/agent-nodes/#connect-mcp-servers',
  '/guides/skills/': '/guides/agent-nodes/#name-skills',
  '/guides/global-workflows/': '/guides/workflow-packs/',
  '/guides/multi-repo-projects/': '/guides/worktrees/#a-folder-with-several-repositories',
  '/guides/sdlc-operations/': '/guides/items-and-stages/',
  '/guides/sdlc-metrics/': '/guides/metrics/',
  '/reference/': '/reference/configuration/',
  '/reference/sdlc-workflows/': '/guides/items-and-stages/',
  '/reference/node-execution/': '/reference/cost-and-tokens/',
  '/reference/database/': '/reference/storage/',
  '/reference/archon-directories/': '/reference/home/',
  '/reference/architecture/':
    'https://github.com/coleam00/Archon/blob/dev/.archon/architecture.md',
  '/adapters/': '/adapters/slack/',
  '/adapters/web/': '/getting-started/server/',
  '/deployment/': '/deployment/docker/',
  '/deployment/local/': '/getting-started/server/',
  '/deployment/cloud/': '/deployment/docker/',
  '/deployment/reverse-proxy/': '/deployment/public-url/',
  '/deployment/windows/': '/getting-started/installation/',
  '/deployment/e2e-testing/': CONTRIBUTING,
  '/deployment/e2e-testing-wsl/': CONTRIBUTING,
  '/contributing/': CONTRIBUTING,
  '/contributing/new-developer-guide/': CONTRIBUTING,
  '/contributing/releasing/': CONTRIBUTING,
  '/contributing/dx-quirks/': CONTRIBUTING,
  '/contributing/cli-internals/': CONTRIBUTING,
};

/** Every old address the site still answers, and where it leads. */
export const redirects: Readonly<Record<string, string>> = {
  ...retiredRegistryRedirects,
  ...foldedPageRedirects,
  '/workflows/': '/plugins/',
};

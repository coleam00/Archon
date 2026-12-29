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
    '/guides/global-workflows/#installed-workflow-packs',
  ])
);

// Pages folded into the value-first path (#4622). Their URLs stay public through these redirects.
const foldedPageRedirects = {
  '/book/': '/getting-started/why-archon/',
  '/book/what-is-archon/': '/getting-started/why-archon/',
  '/book/first-five-minutes/': '/getting-started/quick-start/',
  '/book/how-it-works/': '/reference/sdlc-workflows/',
  '/book/essential-workflows/': '/reference/sdlc-workflows/',
  '/book/isolation/': '/guides/worktrees/',
  '/book/first-command/': '/getting-started/first-workflow/',
  '/book/first-workflow/': '/getting-started/first-workflow/',
  '/book/dag-workflows/': '/reference/workflow-language/',
  '/book/hooks-and-quality/': '/guides/hooks/',
  '/book/quick-reference/': '/reference/cli/',
  '/getting-started/what-archon-is-not/': '/getting-started/why-archon/',
  '/getting-started/concepts/': '/getting-started/why-archon/',
  '/getting-started/overview/': '/getting-started/quick-start/',
  '/guides/authoring-workflows/': '/reference/workflow-language/',
  '/guides/attention-queue/': '/getting-started/operate/',
};

/** Every old address the site still answers, and where it leads. */
export const redirects: Readonly<Record<string, string>> = {
  ...retiredRegistryRedirects,
  ...foldedPageRedirects,
  '/workflows/': '/plugins/',
};

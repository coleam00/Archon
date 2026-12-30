/**
 * Which upgrading pages an update crosses. The installed Archon is older than the releases it
 * moves to, so it reads the list of pages from archon.diy and compares it with the versions the
 * update moves between. It loads no engine code: a Docker install, which `archon update` never
 * opens, asks the same question.
 */
import { UPGRADING_PAGES_URL, upgradingPagesSchema } from '@archon/paths/upgrading-pages';
import type { UpgradingPage } from '@archon/paths/upgrading-pages';
import { FIRST_PARTY_PLUGIN_REPO } from '@archon/plugin-manifest';
import { latestReleaseTag } from '@archon/core/plugins/github-release';
import { readSiteJson } from '@archon/core/utils/site-json';
import { errorText } from './update-move';
import type { CrossedPages } from './update-report';

/** The release versions an update moves between, such as `0.20.0` and `0.21.0`. */
export interface VersionRange {
  from: string;
  to: string;
}

/** What the update asks the network about releases, whatever the install kind. */
export interface ReleaseLookup {
  /** The tag of the latest Archon release. */
  latestRelease(): Promise<string>;
  /** Every upgrading page archon.diy publishes. */
  upgradingPages(): Promise<UpgradingPage[]>;
}

export const releaseLookup: ReleaseLookup = {
  latestRelease: () => latestReleaseTag(FIRST_PARTY_PLUGIN_REPO),
  upgradingPages: async () =>
    (await readSiteJson('the upgrading pages', UPGRADING_PAGES_URL, upgradingPagesSchema)).pages,
};

/**
 * The pages of the releases after `from`, up to and including `to`, oldest first. An update
 * that moves to no newer version asks for no list.
 *
 * A failure becomes `unavailable` on purpose: the pages inform an update and never stop one,
 * and the report says that it could not look and why.
 */
export async function crossedPages(
  versions: () => Promise<VersionRange>,
  upgradingPages: () => Promise<UpgradingPage[]>
): Promise<CrossedPages> {
  try {
    const { from, to } = await versions();
    const { order } = Bun.semver;
    if (order(to, from) <= 0) return { status: 'read', pages: [] };
    const pages = (await upgradingPages())
      .filter(({ version }) => order(version, from) > 0 && order(version, to) <= 0)
      .sort((a, b) => order(a.version, b.version));
    return { status: 'read', pages };
  } catch (error) {
    return { status: 'unavailable', reason: errorText(error) };
  }
}

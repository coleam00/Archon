import { upgradingPagesSchema, type UpgradingPages } from '@archon/paths/upgrading-pages';
import type { APIContext } from 'astro';
import { getUpgradingPages } from '../../data/upgrading-pages';

/** The list `archon update` reads: the release pages of `/upgrading/`, as data. */
export async function GET({ site }: APIContext): Promise<Response> {
  const entries = await getUpgradingPages();
  const list: UpgradingPages = {
    schemaVersion: 1,
    pages: entries.map(({ page, version }) => ({
      version,
      url: new URL(`/${page.id}/`, site).href,
    })),
  };
  // A list the CLI would refuse must fail the build, not reach operators.
  return Response.json(upgradingPagesSchema.parse(list));
}

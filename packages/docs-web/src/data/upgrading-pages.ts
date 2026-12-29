/**
 * The release pages in `upgrading/`, newest first: the one list behind `/upgrading/` and
 * `/upgrading/pages.json`. A release page orders itself with `sidebar.order: -<minor>`, so the
 * sidebar and this list agree without a second list.
 */
import { type CollectionEntry, getCollection } from 'astro:content';

export interface UpgradingEntry {
  page: CollectionEntry<'docs'>;
  /** The release the page is about, which its file name states: `0-21` is `0.21.0`. */
  version: string;
}

function releaseOf(id: string): string {
  const name = /^upgrading\/(\d+)-(\d+)(?:-(\d+))?$/.exec(id);
  if (!name)
    throw new Error(
      `${id} is not named after a release: name a page in upgrading/ <major>-<minor> or <major>-<minor>-<patch>`
    );
  const [, major, minor, patch = '0'] = name;
  return `${major}.${minor}.${patch}`;
}

export async function getUpgradingPages(): Promise<UpgradingEntry[]> {
  const pages = await getCollection(
    'docs',
    doc => doc.id.startsWith('upgrading/') && !doc.data.draft
  );
  return pages
    .sort((a, b) => (a.data.sidebar.order ?? 0) - (b.data.sidebar.order ?? 0))
    .map(page => ({ page, version: releaseOf(page.id) }));
}

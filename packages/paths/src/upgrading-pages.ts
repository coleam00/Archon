/**
 * The upgrading pages as archon.diy publishes them at `/upgrading/pages.json` and
 * `archon update` reads them. Released CLIs read the newest file, so a field may be added but
 * never renamed, retyped or removed; readers ignore a key they do not know.
 */
import { z } from 'zod';

/** The page that lists every upgrading page, for a person or an agent. */
export const UPGRADING_URL = 'https://archon.diy/upgrading/';
export const UPGRADING_PAGES_URL = `${UPGRADING_URL}pages.json`;

const upgradingPageSchema = z.object({
  /** The release the page is about, in full: `0.21.0`. */
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'must be MAJOR.MINOR.PATCH'),
  /** The page's absolute address. */
  url: z.url(),
});

export const upgradingPagesSchema = z.object({
  schemaVersion: z.literal(1),
  pages: z.array(upgradingPageSchema),
});

export type UpgradingPage = z.infer<typeof upgradingPageSchema>;
export type UpgradingPages = z.infer<typeof upgradingPagesSchema>;

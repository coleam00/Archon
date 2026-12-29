/**
 * The one reader of GitHub releases: the latest tag, the expected digest an asset has in the
 * release's `checksums.txt`, and an asset downloaded and checked against it. Plugin installs,
 * `archon serve` and `archon update` read releases through these, so they agree on the
 * checksums format and never hand back bytes that were not verified.
 */
import { createHash } from 'node:crypto';

const GITHUB = 'https://github.com';

/** A release tag as it may appear in a URL path segment or a plugin ref. */
export const RELEASE_TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** One release's files by name; undefined for a file the release does not have. */
export type ReleaseFile = (name: string) => Promise<Uint8Array | undefined>;

export interface Release {
  /** `owner/repo` */
  repo: string;
  tag: string;
  file: ReleaseFile;
}

const assetUrl = (repo: string, tag: string, name: string, githubUrl: string): string =>
  `${githubUrl}/${repo}/releases/download/${encodeURIComponent(tag)}/${name}`;

/** Whether a release has a file, without downloading it. */
export async function releaseHasFile(
  repo: string,
  tag: string,
  name: string,
  githubUrl: string = GITHUB
): Promise<boolean> {
  const url = assetUrl(repo, tag, name, githubUrl);
  const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return true;
}

export function githubRelease(repo: string, tag: string, githubUrl: string = GITHUB): Release {
  return {
    repo,
    tag,
    file: async name => {
      const url = assetUrl(repo, tag, name, githubUrl);
      const response = await fetch(url);
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`${url} returned ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

/** The tag `releases/latest` redirects to. */
export async function latestReleaseTag(repo: string, githubUrl: string = GITHUB): Promise<string> {
  const url = `${githubUrl}/${repo}/releases/latest`;
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  const location = response.headers.get('location');
  const match =
    response.status >= 300 && response.status < 400 && location
      ? /\/releases\/tag\/(.+)$/.exec(new URL(location, url).pathname)
      : null;
  const tag = match ? decodeURIComponent(match[1]) : undefined;
  if (!tag)
    throw new Error(
      `Could not find the latest release of ${repo} (${url} returned ${response.status}). It may have none`
    );
  if (!RELEASE_TAG.test(tag))
    throw new Error(
      `The latest release of ${repo} has the tag ${tag}, which Archon cannot install from: a tag holds only letters, digits and . _ + -`
    );
  return tag;
}

/**
 * The digest `checksums.txt` lists for `asset`. release.yml writes it with `sha256sum`: a
 * lowercase digest, a space, then a space or `*` (binary mode), then the name; a Windows
 * checkout may end lines with CRLF.
 */
export function checksumFor(checksums: string, asset: string): string {
  for (const line of checksums.split('\n')) {
    const match = /^([0-9a-f]{64}) [ *](.+?)\r?$/.exec(line);
    if (match?.[2] === asset) return match[1];
  }
  throw new Error(`checksums.txt has no entry for ${asset}`);
}

/**
 * The digest a release's `checksums.txt` lists for each asset. Throws when the release has no
 * such file; the returned lookup throws for an asset it does not list.
 */
export async function releaseChecksums({
  repo,
  tag,
  file,
}: Release): Promise<(asset: string) => string> {
  const checksums = await file('checksums.txt');
  if (!checksums) throw new Error(`Release ${tag} of ${repo} has no checksums.txt`);
  const text = new TextDecoder().decode(checksums);
  return asset => {
    try {
      return checksumFor(text, asset);
    } catch (error) {
      throw new Error(`Release ${tag} of ${repo}: ${(error as Error).message}`, { cause: error });
    }
  };
}

/** `asset` of `release`, returned only once it matches the release's `checksums.txt`. */
export async function downloadVerifiedAsset(release: Release, asset: string): Promise<Uint8Array> {
  const { repo, tag } = release;
  const bytes = await release.file(asset);
  if (!bytes) throw new Error(`Release ${tag} of ${repo} has no ${asset} for this platform`);
  const expected = (await releaseChecksums(release))(asset);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== expected)
    throw new Error(
      `${asset} does not match checksums.txt of release ${tag} (expected ${expected}, got ${digest})`
    );
  return bytes;
}

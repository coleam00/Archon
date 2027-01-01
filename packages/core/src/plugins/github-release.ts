/**
 * The one reader of GitHub releases: the latest tag, the expected digest an asset has in the
 * release's `checksums.txt`, and an asset downloaded and checked against it. Plugin installs,
 * `archon serve` and `archon update` read releases through these, so they agree on the
 * checksums format and never hand back bytes that were not verified.
 */
import { createHash } from 'node:crypto';
import { assertInstallableTag, checksumsOf, type Checksums } from '@archon/plugin-manifest/release';

const GITHUB = 'https://github.com';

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

/** How long a download may receive nothing. A slow one that still moves is never cut off. */
const STALL_MS = 60_000;

/**
 * The release file at `url`, undefined when there is none. Fails once nothing arrives for
 * `stallMs`. `started` hears the size, if the server gives one, before the bytes arrive.
 */
export async function downloadReleaseFile(
  url: string,
  {
    stallMs = STALL_MS,
    started,
  }: { stallMs?: number; started?: (size: string | null) => void } = {}
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const stalled = new AbortController();
  const timer = setTimeout(() => {
    stalled.abort(new Error(`sent nothing for ${stallMs / 1000} seconds. Try again`));
  }, stallMs);
  try {
    const response = await fetch(url, { signal: stalled.signal });
    timer.refresh();
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    started?.(response.headers.get('content-length'));
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body ?? []) {
      timer.refresh();
      chunks.push(chunk);
    }
    return new Uint8Array(Bun.concatArrayBuffers(chunks));
  } catch (error) {
    // A refused or dropped connection does not say which address it was.
    throw new Error(`${url}: ${(error as Error).message}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

export function githubRelease(
  repo: string,
  tag: string,
  githubUrl: string = GITHUB,
  stallMs?: number
): Release {
  return {
    repo,
    tag,
    file: name => downloadReleaseFile(assetUrl(repo, tag, name, githubUrl), { stallMs }),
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
  assertInstallableTag(repo, tag);
  return tag;
}

/** `checksumsOf` a release whose `checksums.txt` is downloaded for it. */
async function releaseChecksums({ repo, tag, file }: Release): Promise<Checksums> {
  const checksums = await file('checksums.txt');
  return checksumsOf(repo, tag, checksums && new TextDecoder().decode(checksums));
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

/**
 * Clone credentials for a forge URL: a GitHub App installation token, or an environment token.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import {
  GITHUB_COM_HOST,
  githubTokenCredentials,
  readGitHubHost,
  resolveGitHubHost,
  type CloneCredentials,
} from '@archon/git';
import { createLogger, parseOwnerRepo } from '@archon/paths';
import { parseGitRemote } from '@archon/paths/git-remote';
import { resolveGitHubTokenFromEnv } from '../github-auth/config';
import { installCredentialHelper } from '../github-auth/credential-helper-install';
import type { IGitHubAppAuthProvider } from '../github-auth/types';
import { ProjectRegistrationError } from '../services/registration-remote';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('clone');
  return cachedLog;
}

/**
 * Parse a URL safely, returning null for non-URL strings (e.g. bare host/path).
 */
export function safeParseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

type BuildForgeCredentials = (token: string) => CloneCredentials;

const tokenAsUsername: BuildForgeCredentials = token => ({ username: token, password: '' });
const tokenAsOAuth2Password: BuildForgeCredentials = token => ({
  username: 'oauth2',
  password: token,
});

/** Forge auth config: how to resolve a token and turn it into clone credentials. */
interface ForgeAuthEntry {
  hostPattern: string;
  resolveToken: () => string | undefined;
  buildCredentials: BuildForgeCredentials;
}

/** Known exact-hostname → credential source + clone credential mappings. */
const FORGE_AUTH: ForgeAuthEntry[] = [
  {
    hostPattern: GITHUB_COM_HOST.host,
    resolveToken: resolveGitHubTokenFromEnv,
    buildCredentials: githubTokenCredentials,
  },
  {
    hostPattern: 'gitlab.com',
    resolveToken: () => process.env.GITLAB_TOKEN,
    buildCredentials: tokenAsOAuth2Password,
  },
  {
    hostPattern: 'gitea.com',
    resolveToken: () => process.env.GITEA_TOKEN,
    buildCredentials: tokenAsUsername,
  },
];

/**
 * Self-hosted forges: the clone scheme and authority must equal a configured *_URL's.
 * A hostname that merely looks like a forge (gitlab.attacker.example) gets no
 * token, because anyone who can submit a clone URL controls that hostname.
 */
const SELF_HOSTED_FORGE_AUTH: {
  resolveUrl: () => string | undefined;
  resolveToken: () => string | undefined;
  buildCredentials: BuildForgeCredentials;
}[] = [
  {
    resolveUrl: () => readGitHubHost()?.webUrl,
    resolveToken: resolveGitHubTokenFromEnv,
    buildCredentials: githubTokenCredentials,
  },
  {
    resolveUrl: () => process.env.GITEA_URL,
    resolveToken: () => process.env.GITEA_TOKEN,
    buildCredentials: tokenAsUsername,
  },
  {
    resolveUrl: () => process.env.GITLAB_URL,
    resolveToken: () => process.env.GITLAB_TOKEN,
    buildCredentials: tokenAsOAuth2Password,
  },
  {
    resolveUrl: () => process.env.FORGEJO_URL,
    resolveToken: () => process.env.GITEA_TOKEN,
    buildCredentials: tokenAsUsername,
  },
];

/**
 * Resolve forge-specific credentials without adding them to the repository URL.
 * `url` is a clone URL that `validateCloneUrl` has normalized, so a bare
 * `host/path` has already become `https://host/path`.
 *
 * A token goes only over the scheme it was configured for: HTTPS for the known
 * forges, and the configured `*_URL`'s own scheme for a self-hosted forge. An
 * `http://` clone of the same host would send it in cleartext.
 */
export function resolveForgeAuth(url: string): CloneCredentials | undefined {
  const parsed = safeParseUrl(url);
  if (!parsed) return undefined;
  const hostname = parsed.hostname.toLowerCase();
  const known = FORGE_AUTH.find(entry => entry.hostPattern === hostname);
  return known ? resolveKnownForgeAuth(parsed, known) : resolveSelfHostedForgeAuth(parsed);
}

function resolveKnownForgeAuth(parsed: URL, entry: ForgeAuthEntry): CloneCredentials | undefined {
  const token = entry.resolveToken();
  if (parsed.protocol !== 'https:') {
    logWithheldToken(parsed, token, 'https:');
    return undefined;
  }
  return token ? entry.buildCredentials(token) : undefined;
}

function resolveSelfHostedForgeAuth(parsed: URL): CloneCredentials | undefined {
  const authority = parsed.host.toLowerCase();
  for (const entry of SELF_HOSTED_FORGE_AUTH) {
    const forgeUrl = entry.resolveUrl();
    const forgeParsed = forgeUrl ? safeParseUrl(forgeUrl) : null;
    if (forgeParsed?.host.toLowerCase() !== authority) continue;
    const token = entry.resolveToken();
    if (forgeParsed.protocol !== parsed.protocol) {
      logWithheldToken(parsed, token, forgeParsed.protocol);
      continue;
    }
    if (token) return entry.buildCredentials(token);
  }
  return undefined;
}

/**
 * A withheld token is logged, because the clone then fails as an auth error that
 * does not say why. Host and scheme only; never the token or the full URL.
 */
function logWithheldToken(parsed: URL, token: string | undefined, expected: string): void {
  if (!token) return;
  getLog().warn(
    { host: parsed.host.toLowerCase(), scheme: parsed.protocol, expectedScheme: expected },
    'clone.forge_token_withheld_insecure_scheme'
  );
  tellOperator(
    `The token for ${parsed.host.toLowerCase()} is not sent over ${parsed.protocol}//, so Git may be refused. Use ${expected}//.`
  );
}

export interface AppCloneAuth {
  githubAppAuth?: Pick<IGitHubAppAuthProvider, 'getInstallationToken'>;
}

/** The repository an App installation token is minted for, or null when `url` takes none. */
export function appRepository(
  url: string,
  options: AppCloneAuth
): { owner: string; repo: string } | null {
  if (!options.githubAppAuth) return null;
  const parsed = parseGitRemote(url);
  const github = new URL(resolveGitHubHost().webUrl);
  if (parsed.kind !== 'git' || parsed.remote.endpoint !== github.host) return null;
  const { form, repository } = parsed.remote;
  if (form === 'http' && github.protocol === 'https:')
    throw new ProjectRegistrationError('GitHub App URLs require HTTPS.');
  if (`${form}:` !== github.protocol) return null;
  const identity = parseOwnerRepo(repository);
  if (!identity)
    throw new ProjectRegistrationError('GitHub App URLs must identify an owner/repository.');
  return identity;
}

/**
 * The credentials a clone of `url` gets: an App installation token when `url` is on the
 * configured GitHub host over its scheme, otherwise the env token `resolveForgeAuth` binds to
 * the URL's host. `/clone` and GitHub webhook readiness both decide through here.
 */
export async function repositoryCredentials(
  url: string,
  options: AppCloneAuth
): Promise<CloneCredentials | undefined> {
  const repository = appRepository(url, options);
  return repository && options.githubAppAuth
    ? githubTokenCredentials(
        await options.githubAppAuth.getInstallationToken(repository.owner, repository.repo)
      )
    : resolveForgeAuth(url);
}

/** Install the refreshable credential helper an App-mode checkout needs once its clone token expires. */
export async function setupAppRepository(path: string): Promise<void> {
  const result = await installCredentialHelper(path);
  if (result.kind === 'failed') {
    throw new Error(
      `GitHub App repository setup requires the credential helper: ${result.error.message}`,
      { cause: result.error }
    );
  }
}

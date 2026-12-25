/**
 * The GitHub step of `archon setup`: choosing PAT or GitHub App
 * authentication and collecting its credentials, allowlist and webhook secret,
 * then reconciling that choice with the GitHub auth already in both Archon env
 * files and checking the mode the written configuration will activate.
 */
import {
  cancel,
  confirm,
  isCancel,
  log,
  note,
  password,
  select,
  spinner,
  text,
} from '@clack/prompts';
import { existsSync, readFileSync } from 'fs';
import { parse as parseDotenv } from 'dotenv';
import { resolve } from 'path';
import { randomBytes, createPrivateKey } from 'crypto';
import { spawnSync } from 'child_process';
import { execFileAsync } from '@archon/git';
import { expandTilde, getArchonConfigPath } from '@archon/paths';
import { GITHUB_APP_KEYS } from '@archon/paths/github-token-env';
import { loadGitHubAppConfig } from '@archon/core/github-auth/config';
import {
  GITHUB_APP_CREDENTIAL_KEYS,
  GITHUB_PAT_KEYS,
  selectGitHubAuthMode,
} from '@archon/core/utils/github-auth-mode';
import { DEFAULT_BOT_NAME, resolveGitHubMention } from '@archon/core/utils/github-mention';
import {
  cancelSetup,
  emptyAllowlistMeans,
  exitSetup,
  type GitHubConfig,
  type SetupConfig,
  type SetupTarget,
} from './setup-shared';
import {
  hasCompleteAppCredential,
  isDifferentGitHubApp,
  mergeScopedEnv,
  otherScopeEnvPath,
  readEnvFile,
  type SavedValuesDecision,
} from './setup-env';
import { readInstallConfig } from './setup-ai';

/** What the GitHub questions read to say what an unanswered one keeps. */
type GitHubQuestionContext = Pick<SetupTarget, 'scope' | 'repoPath' | 'saved' | 'inheritedEnv'>;

/**
 * Generate a cryptographically secure webhook secret
 */
export function generateWebhookSecret(): string {
  return randomBytes(32).toString('hex');
}

/**
 * Collect GitHub credentials. App mode is offered only at home scope: the App is the
 * install's identity, and the env loader refuses a repository's `.archon/.env` that sets
 * any App key.
 */
export async function collectGitHubConfig(context: GitHubQuestionContext): Promise<GitHubConfig> {
  if (context.scope === 'project') {
    log.info(
      'GitHub App settings belong to the install. Run `archon setup` without `--scope project` for App mode.'
    );
    return collectGitHubPatConfig(context);
  }
  const mode = await select({
    message: 'GitHub authentication mode?',
    initialValue: 'pat',
    options: [
      { value: 'pat', label: 'Personal access token', hint: 'Default for solo use' },
      { value: 'app', label: 'GitHub App', hint: 'Recommended for teams' },
    ],
  });
  if (isCancel(mode)) cancelSetup();
  return mode === 'app' ? collectGitHubAppConfig(context) : collectGitHubPatConfig(context);
}

async function collectGitHubAppConfig(context: GitHubQuestionContext): Promise<GitHubConfig> {
  note(
    'Follow the GitHub App guide for registration, permissions, webhook events, and installation:\n' +
      'https://archon.diy/adapters/github-app-setup/',
    'GitHub App Setup'
  );
  const appId = await text({
    message: 'GitHub App ID:',
    validate: value =>
      value && /^[0-9]+$/.test(value.trim()) && /[1-9]/.test(value)
        ? undefined
        : 'Enter a positive decimal App ID',
  });
  if (isCancel(appId)) cancelSetup();
  const source = await select({
    message: 'GitHub App private key source?',
    options: [
      { value: 'path', label: 'Path to a PEM file' },
      { value: 'inline', label: 'Inline PEM', hint: 'Use literal \\n for line breaks' },
    ],
  });
  if (isCancel(source)) cancelSetup();
  const resolveKeyPath = (value: string): string => resolve(expandTilde(value.trim()));
  const validateKey = (value: string | undefined): string | undefined => {
    if (!value?.trim()) return 'A private key is required';
    try {
      const pem =
        source === 'path'
          ? readFileSync(resolveKeyPath(value), 'utf8')
          : value.replace(/\\r\\n|\\n/g, '\n');
      if (createPrivateKey(pem).asymmetricKeyType !== 'rsa') return 'Use an RSA PEM private key';
    } catch {
      return 'Enter a readable RSA PEM private key';
    }
    return undefined;
  };
  const key =
    source === 'path'
      ? await text({ message: 'GitHub App private key path:', validate: validateKey })
      : await password({ message: 'GitHub App private key (PEM):', validate: validateKey });
  if (isCancel(key)) cancelSetup();
  const webhookSecret = await password({
    message: 'GitHub webhook secret:',
    validate: value =>
      value?.trim() ? undefined : 'Enter the secret configured on your GitHub App',
  });
  if (isCancel(webhookSecret)) cancelSetup();
  const slug = await text({
    message: keepsSavedSlug(context.saved, appId.trim())
      ? 'GitHub App slug (optional, leave empty to keep the saved one):'
      : 'GitHub App slug (optional):',
  });
  if (isCancel(slug)) cancelSetup();
  return {
    mode: 'app',
    appId: appId.trim(),
    privateKey:
      source === 'path'
        ? { source: 'path', value: resolveKeyPath(key) }
        : { source: 'inline', value: key.replace(/\\r\\n|\\n/g, '\n') },
    webhookSecret,
    slug: slug.trim() || undefined,
    allowedUsers: await collectGitHubAllowedUsers(context.saved),
    botMention: await collectBotMention(context),
  };
}

/** Whether an empty slug answer leaves a saved slug in place for this App. */
function keepsSavedSlug(saved: SetupTarget['saved'], appId: string): boolean {
  return (
    Boolean(saved.GITHUB_APP_SLUG?.trim()) &&
    !isDifferentGitHubApp(saved, appId) &&
    !replacesGitHubAuth('app', saved)
  );
}

async function collectGitHubAllowedUsers(saved: SetupTarget['saved']): Promise<string> {
  const allowedUsers = await text({
    message: `Enter allowed GitHub usernames (comma-separated, ${emptyAllowlistMeans(saved.GITHUB_ALLOWED_USERS)}):`,
    placeholder: 'username1,username2',
  });

  if (isCancel(allowedUsers)) cancelSetup();
  return allowedUsers.trim();
}

async function collectGitHubPatConfig(context: GitHubQuestionContext): Promise<GitHubConfig> {
  note(
    'GitHub Personal Access Token Setup\n\n' +
      '1. Go to github.com/settings/tokens\n' +
      '2. Click "Generate new token" -> "Generate new token (classic)"\n' +
      '3. Set an expiration and select these scopes:\n' +
      '   - repo (clone and push, issues, pull requests, and reading CI check\n' +
      '     state, which gh queries through GraphQL statusCheckRollup)\n' +
      '   - workflow (only if runs may change .github/workflows/ files)\n' +
      '4. Generate and copy the token\n\n' +
      'A fine-grained token cannot read GitHub Actions check runs: GitHub exposes\n' +
      'no Checks permission to them, so a workflow that waits on CI stops there.\n' +
      'The repo scope is broad, so prefer GitHub App mode when you want access\n' +
      'granted per repository (docs: adapters/github-app-setup).',
    'GitHub Setup'
  );

  const token = await password({
    message: 'Enter your GitHub Personal Access Token:',
    validate: value => {
      if (!value || value.length < 10) {
        return 'Please enter a valid token';
      }
      return undefined;
    },
  });

  if (isCancel(token)) cancelSetup();

  await ensureGhCliAuth();
  const allowedUsers = await collectGitHubAllowedUsers(context.saved);
  const botMention = await collectBotMention(context);

  return {
    mode: 'pat',
    token,
    webhookSecret: patWebhookSecret(context.saved),
    allowedUsers,
    botMention,
  };
}

/** The saved webhook secret, which the repository webhooks already use, or a new one. */
function patWebhookSecret(saved: SetupTarget['saved']): string {
  const savedSecret = saved.WEBHOOK_SECRET;
  if (savedSecret?.trim()) {
    log.info('Keeping the saved webhook secret (WEBHOOK_SECRET in the env file)');
    return savedSecret;
  }
  log.success('Generated webhook secret (will be saved as WEBHOOK_SECRET in the env file)');
  return generateWebhookSecret();
}

/**
 * Probe `gh` CLI auth — workflows that shell out to `gh` (e.g. `gh issue
 * create`, `gh pr edit`) need this even if the PAT is set, because they call
 * the local `gh` binary, not the API directly.
 */
async function ensureGhCliAuth(): Promise<void> {
  const ghAuthError = await probeGhCliAuth();
  if (ghAuthError === undefined) return;
  log.warning(
    `gh auth check failed: ${ghAuthError}\n` +
      (ghAuthError.includes('not found') ? '' : 'Run: gh auth login')
  );
  // gh auth login is an interactive OAuth flow — only offer it from a TTY.
  if (process.stdout.isTTY) await offerGhAuthLogin();
}

/** Returns why `gh auth status` failed, or undefined when gh is authenticated. */
async function probeGhCliAuth(): Promise<string | undefined> {
  const ghSpin = spinner();
  ghSpin.start('Checking gh CLI authentication...');
  try {
    await execFileAsync('gh', ['auth', 'status'], { timeout: 10_000 });
    ghSpin.stop('gh CLI is authenticated');
    return undefined;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    ghSpin.stop('gh CLI check failed');
    return e.code === 'ENOENT'
      ? 'gh not found in PATH — install it first (https://cli.github.com)'
      : (e.message ?? 'unknown error');
  }
}

async function offerGhAuthLogin(): Promise<void> {
  const runGhLogin = await confirm({
    message: 'Run `gh auth login` now?',
    initialValue: true,
  });
  if (isCancel(runGhLogin) || !runGhLogin) return;
  // spawnSync with inherited stdio so the OAuth prompt reaches the terminal.
  // windows-hide-exempt: the OAuth prompt is meant to be visible in the operator's terminal.
  const ghLoginResult = spawnSync('gh', ['auth', 'login'], { stdio: 'inherit' });
  if (ghLoginResult.error) {
    log.warning(
      `Could not run gh auth login: ${ghLoginResult.error.message}. ` +
        'Install the gh CLI from https://cli.github.com/ and run it manually.'
    );
  } else if (ghLoginResult.status !== 0) {
    // gh exited non-zero (user cancelled, OAuth callback failed, etc.).
    // .error is only set on spawn failure, so without this the wizard
    // would proceed as if auth succeeded.
    log.warning(
      `gh auth login exited with code ${ghLoginResult.status ?? 'null'}. ` +
        'Authentication may not have completed — re-run `gh auth login` manually if needed.'
    );
  }
}

/** The @mention the install answers to if this question changes nothing. */
function currentMention({ scope, repoPath, saved, inheritedEnv }: GitHubQuestionContext): string {
  const otherEnvPath = otherScopeEnvPath(scope, repoPath);
  return resolveGitHubMention(
    effectiveEnv(scope, {
      inheritedEnv,
      selected: saved,
      other: otherEnvPath === undefined ? {} : readEnvFile(otherEnvPath),
    }),
    readInstallConfig(getArchonConfigPath())?.botName || DEFAULT_BOT_NAME
  );
}

async function collectBotMention(context: GitHubQuestionContext): Promise<string | undefined> {
  const customMention = await confirm({
    message: `The GitHub bot answers to @${currentMention(context)}. Set a different @mention name?`,
    initialValue: false,
  });

  if (isCancel(customMention)) cancelSetup();
  if (!customMention) return undefined;

  const mention = await text({
    message: 'Enter the @mention name (without @):',
    placeholder: 'archon',
    validate: value => {
      if (!value?.trim()) return 'Mention name is required';
      if (value.includes('@')) return 'Do not include @ symbol';
      return undefined;
    },
  });

  if (isCancel(mention)) cancelSetup();
  return mention.trim();
}

/** What `reconcileGitHubAuth` settled and found, for the write step. */
interface GitHubAuthReconciliation {
  /** Saved keys the operator agreed to drop for the chosen GitHub authentication. */
  replaceKeys: readonly string[];
  otherGitHubEnv: Record<string, string>;
}

/**
 * The env the loader builds from the environment and both Archon env files, where `selected`
 * holds the values of the file `scope` writes. The project file outranks the home file.
 */
function effectiveEnv(
  scope: SetupTarget['scope'],
  layers: {
    inheritedEnv: NodeJS.ProcessEnv;
    selected: Readonly<Record<string, string>>;
    other: Readonly<Record<string, string>>;
  }
): NodeJS.ProcessEnv {
  const { inheritedEnv, selected, other } = layers;
  return scope === 'project'
    ? { ...inheritedEnv, ...other, ...selected }
    : { ...inheritedEnv, ...selected, ...other };
}

function assertOtherScopeGitHubAuth(
  githubMode: ReturnType<typeof selectGitHubAuthMode>['kind'],
  otherEnvPath: string | undefined,
  otherGitHubEnv: Record<string, string>
): void {
  if (otherEnvPath !== undefined && existsSync(otherEnvPath)) {
    const conflictingKeys = githubMode === 'app' ? GITHUB_PAT_KEYS : GITHUB_APP_CREDENTIAL_KEYS;
    if (conflictingKeys.some(key => otherGitHubEnv[key])) {
      cancel(
        `Conflicting GitHub authentication in ${otherEnvPath}. Remove the other mode's credentials there before running setup again. No env files were changed.`
      );
      exitSetup(1);
    }
  }
}

/** Whether `mode` can only be written by dropping the saved GitHub authentication. */
function replacesGitHubAuth(mode: GitHubConfig['mode'], saved: SetupTarget['saved']): boolean {
  const oppositeKeys = mode === 'app' ? GITHUB_PAT_KEYS : GITHUB_APP_CREDENTIAL_KEYS;
  const replacePartialApp =
    mode === 'app' &&
    !hasCompleteAppCredential(saved) &&
    GITHUB_APP_CREDENTIAL_KEYS.some(key => Boolean(saved[key]));
  return oppositeKeys.some(key => Boolean(saved[key])) || replacePartialApp;
}

/** The saved keys to drop for the collected GitHub authentication, once the operator agrees. */
async function confirmGitHubAuthReplacement(
  github: GitHubConfig,
  saved: Record<string, string>
): Promise<readonly string[]> {
  if (!replacesGitHubAuth(github.mode, saved)) return [];
  const approved = await confirm({
    message: `Replace existing GitHub authentication with ${github.mode === 'app' ? 'GitHub App' : 'personal access token'} mode? A backup will be saved.`,
    initialValue: false,
  });
  if (isCancel(approved) || !approved) {
    cancel('Setup cancelled. Existing configuration was not changed.');
    exitSetup(0);
  }
  // An App's webhook secret is the one typed from the App's settings, so it must win. In
  // token mode a saved one stays for the repository webhooks that use it.
  return [
    ...GITHUB_PAT_KEYS,
    ...GITHUB_APP_KEYS,
    ...(github.mode === 'app' ? ['WEBHOOK_SECRET'] : []),
  ];
}

/**
 * Check the collected GitHub choice against the GitHub auth already saved in
 * the target env file and the other scope's env file. Exits setup on a
 * conflict it cannot resolve, and asks before replacing the saved auth mode.
 */
export async function reconcileGitHubAuth(
  config: SetupConfig,
  { scope, force, repoPath, targetEnvPath }: SetupTarget
): Promise<GitHubAuthReconciliation> {
  const otherEnvPath = otherScopeEnvPath(scope, repoPath);
  const otherGitHubEnv = otherEnvPath === undefined ? {} : readEnvFile(otherEnvPath);
  // Read here even under --force, which still asks before it drops the other auth mode.
  const savedEnv = readEnvFile(targetEnvPath);
  let replaceKeys: readonly string[] = [];
  if (!force && !config.github && selectGitHubAuthMode(savedEnv).kind === 'conflict') {
    cancel(
      `Conflicting GitHub authentication in ${targetEnvPath}. Select GitHub to resolve the conflict. No env files were changed.`
    );
    exitSetup(1);
  }
  if (config.platforms.github) {
    const githubMode = config.github?.mode ?? selectGitHubAuthMode(savedEnv).kind;
    assertOtherScopeGitHubAuth(githubMode, otherEnvPath, otherGitHubEnv);
    if (config.github) {
      replaceKeys = await confirmGitHubAuthReplacement(config.github, savedEnv);
    }
  }
  return { replaceKeys, otherGitHubEnv };
}

/**
 * Throw when the env that results from writing `envContent` with `decision`, layered with the
 * inherited environment and the other scope's env file, would not activate
 * the GitHub auth mode setup configured.
 */
export function assertEffectiveGitHubAuth(
  config: SetupConfig,
  envContent: string,
  { scope, force, targetEnvPath, inheritedEnv, saved }: SetupTarget,
  otherGitHubEnv: Record<string, string>,
  decision: SavedValuesDecision
): void {
  const selected = parseDotenv(
    !force && existsSync(targetEnvPath)
      ? mergeScopedEnv(envContent, readFileSync(targetEnvPath, 'utf8'), decision).content
      : envContent
  );
  const effective = effectiveEnv(scope, { inheritedEnv, selected, other: otherGitHubEnv });
  const mode = selectGitHubAuthMode(effective);
  if (config.github?.mode === 'pat' && mode.kind !== 'pat') {
    throw new Error(
      mode.kind === 'conflict'
        ? mode.message
        : `Effective GitHub configuration does not activate PAT mode. Check ${GITHUB_PAT_KEYS.join(' or ')} and WEBHOOK_SECRET in the environment and both Archon env files.`
    );
  }
  if (
    config.github?.mode === 'app' ||
    (!config.github &&
      mode.kind !== 'pat' &&
      [inheritedEnv, otherGitHubEnv, saved].some(layer =>
        GITHUB_APP_CREDENTIAL_KEYS.some(key => Boolean(layer[key]))
      ))
  ) {
    assertEffectiveGitHubAppAuth(mode, effective);
  }
}

function assertEffectiveGitHubAppAuth(
  mode: ReturnType<typeof selectGitHubAuthMode>,
  effective: NodeJS.ProcessEnv
): void {
  if (mode.kind !== 'app') {
    throw new Error(
      mode.kind === 'conflict'
        ? mode.message
        : 'Effective GitHub configuration does not activate App mode. Check App ID, private key, and webhook secret in the environment and both Archon env files.'
    );
  }
  if (!loadGitHubAppConfig(effective)) {
    throw new Error('Effective GitHub App configuration could not be loaded.');
  }
}

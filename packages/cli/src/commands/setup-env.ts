/**
 * The archon-owned env file that `archon setup` reads and writes: detecting
 * existing configuration, generating content from the wizard's answers, finding
 * the answers that clash with saved values, and the scoped write with its backup.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, chmodSync } from 'fs';
import { parse as parseDotenv } from 'dotenv';
import { dirname } from 'path';
import {
  GITHUB_APP_CREDENTIAL_KEYS,
  GITHUB_APP_PRIVATE_KEY_KEYS,
  GITHUB_PAT_KEYS,
  selectGitHubAuthMode,
} from '@archon/core/utils/github-auth-mode';
import { GITHUB_APP_KEYS } from '@archon/paths/github-token-env';
import { CODEX_SETUP_ENV, readCodexSetupEnv } from '@archon/providers/codex/setup-env';
import { hasInstallCredentialEnv } from '@archon/provider-contract';
import { claudeEnvCredential } from '@archon/providers/claude/credential-env';
import { descriptor as claudeDescriptor } from '@archon/providers/claude/descriptor';
import { descriptor as codexDescriptor } from '@archon/providers/codex/descriptor';
import {
  getArchonEnvPath as pathsGetArchonEnvPath,
  getRepoArchonEnvPath as pathsGetRepoArchonEnvPath,
} from '@archon/paths';
import { archonEnvFiles } from '@archon/paths/env-loader';
import type { GitHubConfig, SetupConfig, SetupTarget, SlackConfig } from './setup-shared';
import { platformNames, SETUP_PLATFORMS } from './setup-platform-selection';
import { PI_BACKENDS, piBackendEnvVar } from './setup-provider-auth';

/** A dotenv file's values, or none when the file does not exist. */
export function readEnvFile(path: string): Record<string, string> {
  return existsSync(path) ? parseDotenv(readFileSync(path, 'utf8')) : {};
}

export function hasCompleteAppCredential(env: Record<string, string | undefined>): boolean {
  return (
    Boolean(env.GITHUB_APP_ID?.trim()) &&
    GITHUB_APP_PRIVATE_KEY_KEYS.some(key => Boolean(env[key]?.trim()))
  );
}

export interface ExistingConfig {
  /**
   * Whether the selected .env holds a credential env var for the provider. A
   * native login (`claude /login`, `codex login`, `pi /login`) lives outside
   * this file and is not read here; doctor's `checkCredential` checks it.
   */
  credentialInEnv: { claude: boolean; codex: boolean; pi: boolean };
  platforms: SetupConfig['platforms'];
}

/**
 * Check for existing configuration at the selected scope's archon-owned env
 * file. Callers pass the scope's path so the Add/Update decision
 * reflects the actual target.
 */
export function checkExistingConfig(envPath: string): ExistingConfig | null {
  if (!existsSync(envPath)) {
    return null;
  }

  const env = parseDotenv(readFileSync(envPath, 'utf-8'));
  const codex = readCodexSetupEnv(env);
  const githubMode = selectGitHubAuthMode(env).kind;
  const nonblankGitHubMode = selectGitHubAuthMode(
    Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.trim()]))
  ).kind;

  return {
    credentialInEnv: {
      claude: hasInstallCredentialEnv(claudeDescriptor.credentials.specs[0], env),
      codex:
        hasInstallCredentialEnv(codexDescriptor.credentials.specs[0], env) ||
        Boolean(codex.idToken && codex.accessToken && codex.refreshToken && codex.accountId),
      // Detection is intentionally API-key-only (no DEFAULT_AI_ASSISTANT=pi check)
      // so that re-runs after partial configs still surface Pi. Doctor checks only
      // the configured default assistant, so Claude users who share the same key
      // env vars never get a Pi login check.
      pi: PI_BACKENDS.some(b => Boolean(env[piBackendEnvVar(b.id)]?.trim())),
    },
    platforms: {
      github: (githubMode === 'app' || githubMode === 'pat') && githubMode === nonblankGitHubMode,
      slack: Boolean(env.SLACK_BOT_TOKEN?.trim()) && Boolean(env.SLACK_APP_TOKEN?.trim()),
    },
  };
}

const SUMMARY_PROVIDERS = [
  ['Claude', 'claude'],
  ['Codex', 'codex'],
  ['Pi', 'pi'],
] as const satisfies readonly (readonly [string, keyof ExistingConfig['credentialInEnv']])[];

/**
 * The "Existing Configuration Found" summary. It says only what setup read from
 * the .env: a provider without a key there may still have a native login, which
 * setup does not check, so it never reports that provider as not configured.
 */
export function formatExistingConfigSummary(existing: ExistingConfig): string {
  const platforms = platformNames(existing.platforms);
  return [
    ...SUMMARY_PROVIDERS.map(
      ([label, key]) =>
        `${label}: ${
          existing.credentialInEnv[key]
            ? 'credential in .env'
            : 'no credential in .env; native login not checked'
        }`
    ),
    `Platforms: ${platforms.length > 0 ? platforms.join(', ') : 'None'}`,
  ].join('\n');
}

/** One thing the operator answered, as it lands in the env file. */
export interface EnvAnswer {
  /** Names the answer in the replace question. */
  label: string;
  entries: readonly EnvEntry[];
  /**
   * Saved keys that cannot be mixed with this answer. Replacing the saved value removes the
   * ones the answer does not write; keeping it leaves out the ones the answer does write.
   */
  exclusive: readonly string[];
}

/** What setup writes: every line of the file, and which of its entries the operator answered. */
class EnvDocument {
  readonly lines: EnvLine[] = [];
  readonly answers: EnvAnswer[] = [];

  /** Comments, defaults and generated values: a saved value wins over these. */
  line(...lines: EnvLine[]): void {
    this.lines.push(...lines);
  }

  answer(label: string, entries: readonly EnvEntry[], exclusive: readonly string[] = []): void {
    this.add({ label, entries, exclusive });
  }

  add(answer: EnvAnswer): void {
    this.lines.push(...answer.entries);
    this.answers.push(answer);
  }
}

/**
 * Generate .env file content from collected configuration
 */
export function generateEnvContent(config: SetupConfig): string {
  return serializeEnvDocument(buildEnv(config, {}).lines);
}

/** The operator's answers in `config`, as entries of the file whose saved values are `saved`. */
export function envAnswers(
  config: SetupConfig,
  saved: Readonly<Record<string, string>>
): readonly EnvAnswer[] {
  return buildEnv(config, saved).answers;
}

/** `saved` only decides which saved keys an answer excludes, never what is written. */
function buildEnv(config: SetupConfig, saved: Readonly<Record<string, string>>): EnvDocument {
  const env = new EnvDocument();
  env.line(
    '# Archon Configuration',
    '# Generated by `archon setup`',
    '',
    '# Database',
    '# Using SQLite (default) - no DATABASE_URL needed',
    '# Set DATABASE_URL=postgresql://... to use PostgreSQL instead.',
    '',
    '# AI Assistants'
  );
  addClaudeEnv(env, config.ai);
  addCodexEnv(env, config.ai);
  addPiEnv(env, config.ai);

  env.line('# Default AI Assistant');
  if (config.ai.defaultAssistant !== undefined)
    env.line(['DEFAULT_AI_ASSISTANT', config.ai.defaultAssistant]);
  env.line('');

  const platformWriters = {
    github: () => {
      if (config.github) addGitHubEnv(env, config.github, saved);
    },
    slack: () => {
      if (config.slack) addSlackEnv(env, config.slack);
    },
  } satisfies Record<keyof SetupConfig['platforms'], () => void>;

  for (const { value } of SETUP_PLATFORMS) {
    if (config.platforms[value]) platformWriters[value]();
  }

  // PORT is intentionally omitted: both the Hono server (packages/core/src/utils/port-allocation.ts)
  // and the Vite dev proxy (packages/web/vite.config.ts) default to 3090 when unset, which keeps
  // them in sync. Writing a fixed PORT here risked a mismatch if ~/.archon/.env leaks a PORT that
  // the Vite proxy (which only reads repo-local .env) never sees — see #1152.
  env.line('# Server', '# PORT=3090  # Default: 3090. Uncomment to override.', '');

  env.line('# Concurrency', ['MAX_CONCURRENT_CONVERSATIONS', '10']);
  return env;
}

/** Archon reads both, so a second one saved beside the answer could still be the one in use. */
const CLAUDE_CREDENTIAL_KEYS = ['CLAUDE_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;

/**
 * The Claude credential the operator gave: one entry for a typed credential, none for
 * `claude /login`. Undefined when they gave none.
 */
export function claudeCredentialAnswer(ai: SetupConfig['ai']): EnvAnswer | undefined {
  if (!ai.claude) return undefined;
  const exclusive = CLAUDE_CREDENTIAL_KEYS;
  if (ai.claudeAuthType === 'global') {
    return { label: 'Claude login (`claude /login`)', entries: [], exclusive };
  }
  if (ai.claudeAuthType === 'apiKey' && ai.claudeApiKey) {
    return { label: 'Claude API key', entries: [['CLAUDE_API_KEY', ai.claudeApiKey]], exclusive };
  }
  if (ai.claudeAuthType === 'oauthToken' && ai.claudeOauthToken) {
    return {
      label: 'Claude OAuth token',
      entries: [['CLAUDE_CODE_OAUTH_TOKEN', ai.claudeOauthToken]],
      exclusive,
    };
  }
  return undefined;
}

function addClaudeEnv(env: EnvDocument, ai: SetupConfig['ai']): void {
  if (!ai.claude) {
    env.line('# Claude not configured', '');
    return;
  }
  if (ai.claudeAuthType === 'global') env.line('# Claude: uses your `claude /login` session');
  const credential = claudeCredentialAnswer(ai);
  if (credential) env.add(credential);
  if (ai.claudeBinaryPath) {
    env.answer('Claude executable path', [['CLAUDE_BIN_PATH', ai.claudeBinaryPath]]);
  }
  env.line('');
}

function addCodexEnv(env: EnvDocument, ai: SetupConfig['ai']): void {
  if (!ai.codex || !ai.codexTokens) return;
  const tokens = ai.codexTokens;
  env.line('# Codex Authentication');
  env.answer(
    'Codex login',
    [
      [CODEX_SETUP_ENV.idToken, tokens.idToken],
      [CODEX_SETUP_ENV.accessToken, tokens.accessToken],
      [CODEX_SETUP_ENV.refreshToken, tokens.refreshToken],
      [CODEX_SETUP_ENV.accountId, tokens.accountId],
    ],
    Object.values(CODEX_SETUP_ENV)
  );
  env.line('');
}

function addPiEnv(env: EnvDocument, ai: SetupConfig['ai']): void {
  if (!ai.pi) {
    env.line('# Pi not configured');
  } else if (ai.piApiKey && ai.piApiKeyEnvVar) {
    env.line('# Pi Authentication');
    env.answer('Pi API key', [[ai.piApiKeyEnvVar, ai.piApiKey]]);
  } else {
    env.line(
      '# Pi configured — log in with `pi /login`, or set the backend API key here',
      `# e.g. ${ai.piApiKeyEnvVar ?? 'ANTHROPIC_API_KEY'}=...`
    );
  }
  env.line('');
}

function addGitHubEnv(
  env: EnvDocument,
  github: GitHubConfig,
  saved: Readonly<Record<string, string>>
): void {
  env.line('# GitHub');
  if (github.mode === 'pat') {
    env.answer(
      'GitHub token',
      GITHUB_PAT_KEYS.map(key => [key, github.token] as const),
      GITHUB_PAT_KEYS
    );
    // Generated by setup, not typed, so a saved one stays for the repository webhooks using it.
    env.line(['WEBHOOK_SECRET', github.webhookSecret]);
  } else {
    env.answer(
      'GitHub App credentials',
      [
        ['GITHUB_APP_ID', github.appId],
        [
          github.privateKey.source === 'path'
            ? 'GITHUB_APP_PRIVATE_KEY_PATH'
            : 'GITHUB_APP_PRIVATE_KEY',
          github.privateKey.value,
        ],
        ...(github.slug ? [['GITHUB_APP_SLUG', github.slug] as const] : []),
        ['WEBHOOK_SECRET', github.webhookSecret],
      ],
      // Inline PEM outranks a path at runtime, so only one key source can stay. The other
      // saved App settings belong to the saved App ID.
      isDifferentGitHubApp(saved, github.appId) ? GITHUB_APP_KEYS : GITHUB_APP_PRIVATE_KEY_KEYS
    );
  }
  if (github.allowedUsers.trim()) {
    env.answer('GitHub allowed users', [['GITHUB_ALLOWED_USERS', github.allowedUsers]]);
  }
  if (github.botMention) {
    env.answer('GitHub @mention', [['GITHUB_BOT_MENTION', github.botMention]]);
  }
  env.line('');
}

/** Whether `saved` holds the settings of another App than `appId`. */
export function isDifferentGitHubApp(
  saved: Readonly<Record<string, string>>,
  appId: string
): boolean {
  const savedId = saved.GITHUB_APP_ID?.trim();
  return Boolean(savedId) && savedId !== appId;
}

function addSlackEnv(env: EnvDocument, slack: SlackConfig): void {
  env.line('# Slack');
  env.answer('Slack tokens', [
    ['SLACK_BOT_TOKEN', slack.botToken],
    ['SLACK_APP_TOKEN', slack.appToken],
  ]);
  if (slack.allowedUserIds.trim()) {
    env.answer('Slack allowed users', [['SLACK_ALLOWED_USER_IDS', slack.allowedUserIds]]);
  }
  env.line(['SLACK_STREAMING_MODE', 'batch'], '');
}

/** An answer that cannot take effect while the saved values stay. */
export interface AnswerConflict {
  answer: EnvAnswer;
  /** Keys whose saved value differs from the answer's. */
  replaces: string[];
  /** Saved keys the answer does not write and cannot be mixed with. */
  removes: string[];
}

export function conflictingAnswers(
  answers: readonly EnvAnswer[],
  saved: Readonly<Record<string, string>>
): AnswerConflict[] {
  return answers.flatMap(answer => {
    const entries = new Map(answer.entries);
    const replaces = answer.entries
      .filter(([key, value]) => saved[key]?.trim() && saved[key].trim() !== value.trim())
      .map(([key]) => key);
    const removes = answer.exclusive.filter(key => saved[key]?.trim() && !entries.has(key));
    return replaces.length + removes.length > 0 ? [{ answer, replaces, removes }] : [];
  });
}

/**
 * Resolve the target path for the selected scope. Delegates to `@archon/paths`
 * so Docker (`/.archon`), the `ARCHON_HOME` override, and the "undefined"
 * literal guard behave identically to the loader. Never resolves to
 * `<repoPath>/.env` — that path belongs to the user.
 */
export function resolveScopedEnvPath(scope: 'home' | 'project', repoPath: string): string {
  if (scope === 'project') return pathsGetRepoArchonEnvPath(repoPath);
  return pathsGetArchonEnvPath();
}

/**
 * The env file of the scope setup is not writing: the install's file for `project`,
 * `<repoPath>/.archon/.env` for `home`. Undefined when the project's `.archon/.env` is
 * the install's own file, as the loader decides, so there is no other scope.
 */
export function otherScopeEnvPath(scope: 'home' | 'project', repoPath: string): string | undefined {
  const { user, repo } = archonEnvFiles(repoPath);
  if (repo === undefined) return undefined;
  return scope === 'home' ? repo : user;
}

/** One place Archon's env comes from. */
interface EnvLayer {
  /** How the place is named to the operator; an env file is named by its path. */
  place: string;
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * The places Archon's env comes from, in the order `loadArchonEnv` applies them: a later one
 * wins. `written` stands for the content of the file setup writes, so a caller can ask about
 * content that is not on disk yet.
 */
export function envLayers(
  {
    scope,
    repoPath,
    targetEnvPath,
    inheritedEnv,
  }: Pick<SetupTarget, 'scope' | 'repoPath' | 'targetEnvPath' | 'inheritedEnv'>,
  written: Readonly<Record<string, string>> = readEnvFile(targetEnvPath)
): EnvLayer[] {
  const target: EnvLayer = { place: targetEnvPath, env: written };
  const otherPath = otherScopeEnvPath(scope, repoPath);
  const other: EnvLayer[] =
    otherPath === undefined ? [] : [{ place: otherPath, env: readEnvFile(otherPath) }];
  return [
    { place: 'your shell environment', env: inheritedEnv },
    ...(scope === 'project' ? [...other, target] : [target, ...other]),
  ];
}

/** The env Archon ends up with once `layers` are applied; a blank value overrides too. */
export function effectiveEnv(layers: readonly EnvLayer[]): NodeJS.ProcessEnv {
  return Object.fromEntries(layers.flatMap(({ env }) => Object.entries(env)));
}

/** An env key that keeps the operator's Claude credential out of use, and where to remove it. */
interface CredentialInTheWay {
  key: string;
  places: string[];
}

/**
 * Every env key to remove, and from where, before Claude uses the credential in `answer`,
 * which setup saved in `targetPlace`. Empty when Claude already uses it. Removing one can
 * expose the next, so each is taken out of the layers before asking the provider's rule again.
 */
export function claudeCredentialsInTheWay(
  layers: readonly EnvLayer[],
  targetPlace: string,
  answer: EnvAnswer
): CredentialInTheWay[] {
  const [ownKey, ownValue] = answer.entries[0] ?? [];
  const env = effectiveEnv(layers);
  const inUse = claudeEnvCredential(env);
  // By value: the same key under another name is still the operator's.
  if (inUse && env[inUse]?.trim() === ownValue?.trim()) return [];

  const inTheWay: CredentialInTheWay[] = [];
  let rest = layers;
  const takeOut = (key: string, from: readonly EnvLayer[]): void => {
    inTheWay.push({ key, places: from.map(({ place }) => place) });
    rest = rest.map(layer =>
      from.includes(layer)
        ? {
            place: layer.place,
            env: Object.fromEntries(Object.entries(layer.env).filter(([name]) => name !== key)),
          }
        : layer
    );
  };

  // The operator's own key loses only to a later place, where a blank value overrides it too.
  if (ownKey && env[ownKey]?.trim() !== ownValue?.trim()) {
    const target = layers.findIndex(({ place }) => place === targetPlace);
    takeOut(
      ownKey,
      layers.slice(target + 1).filter(layer => layer.env[ownKey] !== undefined)
    );
  }
  for (;;) {
    const key = claudeEnvCredential(effectiveEnv(rest));
    if (key === undefined || key === ownKey) return inTheWay;
    // Every place, not only the winning one: removing that one exposes the next.
    takeOut(
      key,
      rest.filter(layer => layer.env[key])
    );
  }
}

/**
 * dotenv does not unescape quotes or backslashes. Choose a representation its
 * parser can round-trip rather than applying JavaScript string escaping.
 */
export function serializeEnv(entries: Record<string, string>): string {
  return serializeEnvDocument(Object.entries(entries));
}

type EnvEntry = readonly [key: string, value: string];
type EnvLine = string | EnvEntry;

function serializeEnvDocument(document: EnvLine[]): string {
  const entries: Record<string, string> = {};
  const lines: string[] = [];
  const trailing: string[] = [];
  for (const entry of document) {
    if (typeof entry === 'string') {
      lines.push(entry);
      continue;
    }
    const [key, value] = entry;
    entries[key] = value;
    const line = serializeEnvEntry(key, value);
    // An unmatched opening quote can close in a later entry, even in a comment.
    // Put values requiring this bare representation after the rest of the document.
    if (/^["'`]/.test(value) && line === `${key}=${value}`) trailing.push(line);
    else lines.push(line);
  }
  const content =
    [...lines, ...trailing].join('\n') + (lines.length + trailing.length > 0 ? '\n' : '');
  const parsed = parseDotenv(content);
  if (
    Object.keys(parsed).length !== Object.keys(entries).length ||
    Object.entries(entries).some(([key, value]) => parsed[key] !== value)
  ) {
    throw new Error('Cannot serialize env without changing its values');
  }
  return content;
}

function serializeEnvEntry(key: string, value: string): string {
  const encodedLineBreaks = value.replace(/\n/g, '\\n').replace(/\r/g, '\\r');
  const candidates: string[] = [];
  // Prefer quoted forms for leading quotes, which can consume later entries.
  if (!/^["'`]/.test(value)) candidates.push(`${key}=${value}`);
  for (const [quote, contents] of [
    ['"', encodedLineBreaks],
    ["'", value],
    ['`', value],
  ]) {
    if (!contents.replaceAll(`\\${quote}`, '').includes(quote)) {
      candidates.push(`${key}=${quote}${contents}${quote}`);
    }
  }
  candidates.push(`${key}=${value}`);
  const line = candidates.find(candidate => parseDotenv(candidate)[key] === value);
  if (line === undefined)
    throw new Error(`Cannot serialize env key ${key} without changing its value`);
  return line;
}

/**
 * Produce a filesystem-safe ISO timestamp (no `:` or `.` characters).
 */
function backupTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

interface WriteScopedEnvResult {
  targetPath: string;
  backupPath: string | null;
  /** Keys present in the existing file that were preserved against the proposed set. */
  preservedKeys: string[];
  /** True when `--force` overrode the merge. */
  forced: boolean;
}

function removeEmptyAppAuth(existing: Record<string, string>): void {
  for (const key of GITHUB_APP_KEYS) {
    if (existing[key] !== undefined && !existing[key].trim()) delete existing[key];
  }
  for (const key of GITHUB_PAT_KEYS) {
    if (!existing[key]) delete existing[key];
  }
}

/** Drop blank saved GitHub keys that would shadow or disable the auth being kept or written. */
function prepareExistingGitHubAuth(
  existing: Record<string, string>,
  proposed: Record<string, string>
): void {
  if (proposed.GITHUB_APP_ID || (!proposed.GITHUB_TOKEN && hasCompleteAppCredential(existing))) {
    removeEmptyAppAuth(existing);
  } else if (proposed.GITHUB_TOKEN) {
    for (const key of GITHUB_APP_CREDENTIAL_KEYS) {
      if (!existing[key]) delete existing[key];
    }
  }
}

function mergeEnvValues(
  existing: Record<string, string>,
  proposed: Record<string, string>,
  preservedKeys: string[]
): Record<string, string> {
  const merged: Record<string, string> = { ...existing };
  for (const [key, value] of Object.entries(proposed)) {
    const prior = existing[key];
    // Treat whitespace-only existing values as empty — otherwise a
    // copy-paste stray `   ` would silently defeat the wizard's update for
    // that key forever.
    const priorIsEmpty = prior === undefined || prior.trim() === '';
    if (!(key in existing) || priorIsEmpty) {
      merged[key] = value;
    } else {
      preservedKeys.push(key);
    }
  }
  return merged;
}

/** What the operator decided about saved values that clash with their answers. */
export interface SavedValuesDecision {
  /**
   * Saved values dropped before the merge, so the proposed content decides these keys: a key
   * it includes is written, a key it leaves out is removed.
   */
  replaceKeys: readonly string[];
  /** Proposed values left out, because they cannot stand beside a saved value that is kept. */
  omitKeys: readonly string[];
}

/**
 * Merge proposed env content into an existing file. Saved non-blank values win and keys
 * setup does not write survive, except where the operator's `decision` says otherwise.
 */
export function mergeScopedEnv(
  content: string,
  existingRaw: string,
  { replaceKeys, omitKeys }: SavedValuesDecision = { replaceKeys: [], omitKeys: [] }
): { content: string; preservedKeys: string[] } {
  const preservedKeys: string[] = [];
  const existing = parseDotenv(existingRaw);
  const proposed = parseDotenv(content);
  for (const key of replaceKeys) delete existing[key];
  prepareExistingGitHubAuth(existing, proposed);
  for (const key of omitKeys) {
    delete proposed[key];
    if (existing[key]?.trim()) preservedKeys.push(key);
  }
  const merged = mergeEnvValues(existing, proposed, preservedKeys);
  return { content: serializeEnv(merged), preservedKeys };
}

/**
 * Write env content to exactly one archon-owned file, selected by scope.
 * Without `force` it merges through `mergeScopedEnv`: saved values stay unless
 * the operator's `decision` replaces them. Backs up the existing file (if any)
 * before every rewrite, even when `--force` is set.
 */
export function writeScopedEnv(
  content: string,
  options: {
    scope: 'home' | 'project';
    repoPath: string;
    force: boolean;
    decision?: SavedValuesDecision;
  }
): WriteScopedEnvResult {
  const targetPath = resolveScopedEnvPath(options.scope, options.repoPath);
  const parentDir = dirname(targetPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }

  const exists = existsSync(targetPath);
  let backupPath: string | null = null;
  if (exists) {
    backupPath = `${targetPath}.archon-backup-${backupTimestamp()}`;
    copyFileSync(targetPath, backupPath);
    // Backups carry tokens/secrets — match the 0o600 we set on the live file.
    chmodSync(backupPath, 0o600);
  }

  const preservedKeys: string[] = [];
  let finalContent: string;

  if (options.force || !exists) {
    finalContent = content;
    if (options.force && backupPath) {
      process.stderr.write(
        `[archon] --force: overwriting ${targetPath} (backup at ${backupPath})\n`
      );
    }
  } else {
    const merged = mergeScopedEnv(content, readFileSync(targetPath, 'utf-8'), options.decision);
    preservedKeys.push(...merged.preservedKeys);
    finalContent = merged.content;
  }

  // 0o600 — env files hold secrets. Prevents group/world-readable writes on a
  // permissive umask. writeFileSync's default mode is 0o666 & ~umask.
  writeFileSync(targetPath, finalContent, { mode: 0o600 });
  // writeFileSync preserves mode for existing files; chmod guarantees 0o600
  // even when overwriting a file that pre-existed with looser permissions.
  chmodSync(targetPath, 0o600);
  return { targetPath, backupPath, preservedKeys, forced: options.force && exists };
}

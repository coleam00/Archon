/**
 * Types and early-exit helpers shared by the setup wizard modules.
 */
import { cancel } from '@clack/prompts';
import { createLogger } from '@archon/paths';
import type { PlatformSelection } from './setup-platform-selection';

let cachedLog: ReturnType<typeof createLogger> | undefined;
export function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('cli.setup');
  return cachedLog;
}

export interface SetupConfig {
  ai: {
    claude: boolean;
    claudeAuthType?: 'global' | 'apiKey' | 'oauthToken';
    claudeApiKey?: string;
    claudeOauthToken?: string;
    /** Absolute path to the Claude Code executable. Written as CLAUDE_BIN_PATH
     *  in ~/.archon/.env. When unset, a compiled Archon searches for Claude Code and a
     *  source install uses the Claude Agent SDK's own binary. */
    claudeBinaryPath?: string;
    codex: boolean;
    codexTokens?: CodexTokens;
    pi: boolean;
    /** e.g. 'anthropic/claude-haiku-4-5' — written to ~/.archon/config.yaml */
    piModel?: string;
    /** API key value for the chosen Pi backend */
    piApiKey?: string;
    /** Canonical env var name for the chosen Pi backend, e.g. 'ANTHROPIC_API_KEY' */
    piApiKeyEnvVar?: string;
    /** Every name Pi reads for that backend, primary first: a hand-set fallback overrides
     *  Pi's own login too, so the credential check walks the whole list. */
    piApiKeyEnvVars?: readonly string[];
    /** True when the user chose Pi's own login (`pi /login`) over a key */
    piLogin?: boolean;
    /** The install default after this run, kept or chosen. Undefined when no provider was
     *  selected, which leaves the saved default alone. */
    defaultAssistant: string | undefined;
    /** Default CHAT model for the default assistant — written to
     *  ~/.archon/config.yaml as `assistants.<defaultAssistant>.model` (#1999).
     *  Unset when the user keeps the SDK default. For Pi it is the model
     *  chosen in collectPiConfig. */
    defaultModel?: string;
  };
  platforms: PlatformSelection;
  github?: GitHubConfig;
  slack?: SlackConfig;
}

export type GitHubConfig = {
  webhookSecret: string;
  allowedUsers: string;
  botMention?: string;
} & (
  | { mode: 'pat'; token: string }
  | {
      mode: 'app';
      appId: string;
      slug?: string;
      privateKey: { source: 'path' | 'inline'; value: string };
    }
);

export interface SlackConfig {
  botToken: string;
  appToken: string;
  allowedUserIds: string;
}

export interface CodexTokens {
  idToken: string;
  accessToken: string;
  refreshToken: string;
  accountId: string;
}

/** The env file this run writes, and what is set there and around it. */
export interface SetupTarget {
  scope: 'home' | 'project';
  force: boolean;
  repoPath: string;
  targetEnvPath: string;
  /** The values in the target file that a write keeps; none under `--force`, which replaces it. */
  saved: Readonly<Record<string, string>>;
  /** Environment before CLI startup overlays the Archon env files. */
  inheritedEnv: NodeJS.ProcessEnv;
}

export interface SetupOptions {
  /** Environment before CLI startup overlays the Archon env files. */
  inheritedEnv?: NodeJS.ProcessEnv;
  spawn?: boolean;
  providers?: readonly string[];
  repoPath: string;
  /** Which archon-owned file to target. Default: 'home'. */
  scope?: 'home' | 'project';
  /** Skip merge and overwrite the target wholesale (backup still written). Default: false. */
  force?: boolean;
}

/** What leaving an allowlist question empty does: it never clears a saved list. */
export function emptyAllowlistMeans(savedList: string | undefined): string {
  return savedList?.trim() ? 'or leave empty to keep the saved list' : 'or leave empty for all';
}

/**
 * Ends setup early. Thrown instead of calling `process.exit` so the CLI's
 * `main()` returns the code through its `finally`, which flushes telemetry.
 */
export class SetupExit extends Error {
  constructor(readonly exitCode: 0 | 1) {
    super(`setup exited with ${exitCode}`);
  }
}

export function exitSetup(exitCode: 0 | 1): never {
  throw new SetupExit(exitCode);
}

export function cancelSetup(): never {
  cancel('Setup cancelled.');
  exitSetup(0);
}

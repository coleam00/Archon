import { formatCodexSetupDeprecation } from '@archon/providers/codex/setup-env';
import {
  CLAUDE_BOOT_CHECKED,
  CLAUDE_CREDENTIAL_ENV,
  hasClaudeBootAuthPosture,
} from './claude-auth-posture';
import { CODEX_BOOT_CHECKED, readCodexBootAuth } from './codex-auth-posture';

export interface BootLogEvent {
  level: 'fatal' | 'warn';
  fields: Record<string, unknown>;
  msg: string;
}

/**
 * The boot AI-credential check as data: what to log, and whether to exit because no
 * provider has a credential. Fields carry env names only, never values.
 */
export function checkAiAuth(
  env: NodeJS.ProcessEnv,
  envFile: string | undefined
): { events: BootLogEvent[]; exit: boolean } {
  const hasClaude = hasClaudeBootAuthPosture(env);
  const codex = readCodexBootAuth(env);
  const events: BootLogEvent[] = [];
  if (codex.deprecated.length > 0) {
    events.push({
      level: 'warn',
      fields: { hint: formatCodexSetupDeprecation(codex.deprecated) },
      msg: 'codex_setup_env_deprecated',
    });
  }
  if (!hasClaude && !codex.hasCredentials) {
    events.push({
      level: 'fatal',
      fields: {
        checked: { claude: CLAUDE_BOOT_CHECKED, codex: CODEX_BOOT_CHECKED },
        hints: [
          'Set CLAUDE_USE_GLOBAL_AUTH=true in .env (requires `claude /login` first)',
          `Or set ${CLAUDE_CREDENTIAL_ENV.join(' or ')} in .env`,
          `Or set ${CODEX_BOOT_CHECKED.join(' or ')} in .env`,
          'See .env.example for all options',
        ],
        envFile,
      },
      msg: 'no_ai_credentials',
    });
    return { events, exit: true };
  }
  if (!hasClaude) {
    events.push({
      level: 'warn',
      fields: { checked: CLAUDE_BOOT_CHECKED },
      msg: 'claude_credentials_missing',
    });
  }
  if (!codex.hasCredentials) {
    events.push({
      level: 'warn',
      fields: { checked: CODEX_BOOT_CHECKED },
      msg: 'codex_credentials_missing',
    });
  }
  return { events, exit: false };
}

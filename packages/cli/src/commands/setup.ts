/**
 * Setup command - Interactive CLI wizard for Archon credential configuration
 *
 * Guides users through configuring:
 * - Selected maintained AI providers and their native authentication
 * - Platform connections (GitHub, Slack — all skippable)
 *
 * SQLite is the implicit default; no database prompt. PostgreSQL users set
 * DATABASE_URL by hand (documented separately).
 *
 * Writes configuration to one archon-owned env file, chosen by --scope:
 *   - 'home'    (default)  → ~/.archon/.env
 *   - 'project'            → <repo>/.archon/.env
 *
 * Never writes to <repo>/.env — that file is stripped at boot by stripCwdEnv()
 * (see #1302 / #1303 three-path model). Writing there would be incoherent
 * (values would be silently deleted on the next run).
 *
 * Writes merge by default: an answer replaces a different saved value once the
 * operator agrees (`settleSavedAnswers`), everything else saved survives, and a
 * timestamped backup is written before every rewrite. `--force` skips the merge
 * and replaces the file, but still backs up.
 */
import {
  intro,
  outro,
  text,
  select,
  confirm,
  note,
  spinner,
  isCancel,
  cancel,
  log,
} from '@clack/prompts';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { type Document, isScalar, parseDocument, Scalar, YAMLMap } from 'yaml';
import { parseConfigMapping } from '@archon/core/config/config-file';
import { yamlTextReadsAs } from '@archon/core/config';
import { cliWriters } from '../utils/cli-writers';
import { getArchonConfigPath } from '@archon/paths';
import { claudeEnvCredential } from '@archon/providers/claude/credential-env';
import { archonEnvFiles, repoScopeRefusal } from '@archon/paths/env-loader';
import { parse as parseDotenv } from 'dotenv';
import { copyArchonSkill } from './skill';
import {
  SetupExit,
  cancelSetup,
  exitSetup,
  getLog,
  type SetupConfig,
  type SetupOptions,
  type SetupTarget,
} from './setup-shared';
import { reconcilePiCredential } from './setup-pi-credential';
import { settleSavedAnswers } from './setup-saved-answers';
import {
  checkExistingConfig,
  claudeCredentialAnswer,
  claudeCredentialsInTheWay,
  conflictingAnswers,
  effectiveEnv,
  envLayers,
  type ExistingConfig,
  formatExistingConfigSummary,
  generateEnvContent,
  readEnvFile,
  resolveScopedEnvPath,
  writeScopedEnv,
} from './setup-env';
import { collectAIConfig, confirmModelTiers, writeInstallDefaults } from './setup-ai';
import {
  assertEffectiveGitHubAuth,
  collectGitHubConfig,
  reconcileGitHubAuth,
} from './setup-github';
import { collectPlatforms, collectSlackConfig } from './setup-platforms';
import { setupLaunchCommand, spawnTerminalWithSetup } from './setup-spawn';
import {
  createPlatformSelection,
  platformNames,
  SETUP_PLATFORMS,
} from './setup-platform-selection';
import type { PlainExit } from '../utils/exit-codes';

// =============================================================================
// File Generation and Writing
// =============================================================================

/**
 * Result of attempting to bootstrap project-scoped Archon config.
 *  - `created`: `.archon/config.yaml` did not exist; we wrote a starter.
 *  - `existed`: file already present; left untouched (idempotent re-run).
 *  - `failed`: mkdir or write failed (permissions, read-only FS, etc.).
 *    Setup continues — the user can hand-create the file later.
 */
export type BootstrapProjectConfigResult =
  | { state: 'created'; path: string }
  | { state: 'existed'; path: string }
  | { state: 'failed'; path: string; error: string };

/**
 * Create `<projectPath>/.archon/config.yaml` with a commented-out template if
 * absent. Pairs with the skill install — gives the user a place to put
 * per-project overrides without manual mkdir. Workflows/commands/scripts
 * subdirs are intentionally not created; empty directories would clutter
 * users' trees and Archon's loaders handle their absence cleanly.
 */
export function bootstrapProjectConfig(projectPath: string): BootstrapProjectConfigResult {
  const archonDir = join(projectPath, '.archon');
  const configPath = join(archonDir, 'config.yaml');
  try {
    mkdirSync(archonDir, { recursive: true });
    // `wx` flag = exclusive create. Atomic against a concurrent create between
    // a check and a write, so an in-flight user edit is never overwritten.
    writeFileSync(
      configPath,
      [
        '# Project-scoped Archon config',
        '# Inherits defaults from ~/.archon/config.yaml.',
        '# Reference: https://archon.diy/reference/configuration/',
        '#',
        '# Examples:',
        '#   assistants:',
        '#     claude:',
        '#       model: sonnet',
        '#   docs:',
        '#     path: docs',
        '',
      ].join('\n'),
      { mode: 0o644, flag: 'wx' }
    );
    return { state: 'created', path: configPath };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EEXIST') {
      return { state: 'existed', path: configPath };
    }
    return {
      state: 'failed',
      path: configPath,
      error: e.message,
    };
  }
}

// =============================================================================
// Main Setup Command
// =============================================================================

/**
 * Main setup command entry point. Resolves to the process exit code.
 */
export async function setupCommand(options: SetupOptions): Promise<PlainExit> {
  try {
    await runSetup(options);
    return 0;
  } catch (error) {
    if (error instanceof SetupExit) return error.exitCode;
    throw error;
  }
}

/**
 * The wizard in order: add providers and collect answers, settle credential conflicts,
 * write the env file and config, then finish the project steps. Every credential conflict
 * is settled before the env file is written, so cancelling one leaves that file unchanged.
 */
async function runSetup(options: SetupOptions): Promise<void> {
  if (options.spawn) {
    await openSetupTerminal(options);
    return;
  }

  intro('Archon Setup Wizard');

  const scope = options.scope ?? 'home';
  const force = options.force ?? false;
  const targetEnvPath = resolveScopedEnvPath(scope, options.repoPath);

  reportLegacyRepoEnv(options.repoPath);
  refuseUnloadableProjectEnv(options.repoPath);
  const existing = checkExistingConfig(targetEnvPath);
  const target: SetupTarget = {
    scope,
    force,
    repoPath: options.repoPath,
    targetEnvPath,
    saved: force ? {} : readEnvFile(targetEnvPath),
    inheritedEnv: options.inheritedEnv ?? process.env,
  };
  const mode = await selectSetupMode(existing, force);
  const s = spinner();
  const ai = await collectAIConfig(options);
  // Right after the Pi answers, so a conflict is settled before the platform questions
  // and cancelling here doesn't throw away the platform answers.
  const agreedKeys = await reconcilePiCredential(ai, target, target.inheritedEnv);
  let config: SetupConfig;
  if (mode === 'add') {
    config = await collectAdditionalConfig(ai, existing, target, s);
  } else {
    const platforms = await collectPlatforms();
    config = { ai, platforms };
    await collectPlatformCredentials(config, platforms, target);
  }
  const writeResult = await writeConfiguration(config, target, agreedKeys, s);
  // Before the later steps, which can still end setup with the credential already saved.
  warnOverriddenClaudeCredential(config.ai, target);

  await writeInstallDefaults(config.ai);
  await writePiModelPreference(config.ai);
  if (config.ai.defaultAssistant !== undefined) await confirmModelTiers(config.ai.defaultAssistant);
  reportEnvWrite(writeResult);

  const installation = await installProjectSkill(options.repoPath, s);
  await configureDocsPath(installation.projectPath);
  showSetupSummary(config, scope, writeResult.targetPath, installation);
  await finishSetup();
}

async function openSetupTerminal(options: SetupOptions): Promise<void> {
  console.log('Opening setup wizard in a new terminal window...');
  const result = await spawnTerminalWithSetup(options);

  if (result.success) {
    console.log('Setup wizard opened. Complete the setup in the new terminal window.');
  } else {
    const changeDirectory =
      process.platform === 'win32'
        ? `cd /d "${options.repoPath}"`
        : `cd '${options.repoPath.replaceAll("'", "'\"'\"'")}'`;
    console.log('');
    console.log(
      process.platform === 'win32'
        ? 'Next step: run the setup wizard in Command Prompt (cmd.exe).'
        : 'Next step: run the setup wizard in a separate terminal.'
    );
    console.log('');
    console.log(`    ${changeDirectory} && ${setupLaunchCommand(options)}`);
    console.log('');
    console.log(
      'Come back here and let me know when you finish so I can verify your configuration.'
    );
    exitSetup(1);
  }
}

function reportLegacyRepoEnv(repoPath: string): void {
  const legacyRepoEnv = join(repoPath, '.env');
  if (existsSync(legacyRepoEnv)) {
    log.info(
      `Note: ${legacyRepoEnv} exists but is not managed by archon.\n` +
        '      Values there are stripped from the archon process at runtime (safety guard).\n' +
        '      Put archon env vars in ~/.archon/.env (home scope) or ' +
        `${join(repoPath, '.archon', '.env')} (project scope).`
    );
  }
}

/**
 * Stop before any question when the project's `.archon/.env` is one the env loader
 * refuses. Setup merges into that file and keeps its keys, so it would report success
 * for a project Archon then cannot start in.
 */
function refuseUnloadableProjectEnv(repoPath: string): void {
  // The loader's repo-scope file: none when the project's .archon/.env is the install's own.
  const projectEnvPath = archonEnvFiles(repoPath).repo;
  if (projectEnvPath === undefined || !existsSync(projectEnvPath)) return;
  const refusal = repoScopeRefusal(
    projectEnvPath,
    parseDotenv(readFileSync(projectEnvPath, 'utf8'))
  );
  if (refusal) {
    cancel(`${refusal} No env files were changed.`);
    exitSetup(1);
  }
}

type SetupMode = 'add' | 'update';

async function selectSetupMode(
  existing: ExistingConfig | null,
  force: boolean
): Promise<SetupMode> {
  if (!existing) return 'update';
  note(formatExistingConfigSummary(existing), 'Existing Configuration Found');

  const modeChoice = await select({
    message: 'What would you like to do?',
    options: [
      {
        value: 'add',
        label: 'Add providers or platforms',
        hint: force
          ? 'Re-enter existing platform credentials and configure additions before replacing the file'
          : 'Keep existing credentials, and ask before replacing one you enter again',
      },
      {
        value: 'update',
        label: 'Update config',
        hint: force
          ? 'Replace the whole file with what you enter; a backup is saved'
          : 'Enter settings again; everything you do not re-enter is kept',
      },
    ],
  });

  if (isCancel(modeChoice)) cancelSetup();

  return modeChoice;
}

async function collectAdditionalConfig(
  ai: SetupConfig['ai'],
  existing: ExistingConfig | null,
  target: SetupTarget,
  s: ReturnType<typeof spinner>
): Promise<SetupConfig> {
  s.start('Loading existing configuration...');

  s.stop('Existing configuration loaded');

  log.info('Select additional platforms to configure');
  const newPlatforms = await collectPlatforms();

  const config: SetupConfig = {
    ai,
    platforms: createPlatformSelection(
      platform => (existing?.platforms[platform] ?? false) || newPlatforms[platform]
    ),
  };

  if (target.force) {
    log.info('--force replaces the env file. Re-enter credentials for all configured platforms.');
  }

  await collectPlatformCredentials(
    config,
    createPlatformSelection(
      platform => config.platforms[platform] && (target.force || !existing?.platforms[platform])
    ),
    target
  );
  return config;
}

async function collectPlatformCredentials(
  config: SetupConfig,
  platforms: SetupConfig['platforms'],
  target: SetupTarget
): Promise<void> {
  const collectors = {
    github: async () => {
      config.github = await collectGitHubConfig(target);
    },
    slack: async () => {
      config.slack = await collectSlackConfig(target);
    },
  } satisfies Record<keyof SetupConfig['platforms'], () => Promise<void>>;

  for (const { value } of SETUP_PLATFORMS) {
    if (platforms[value]) await collectors[value]();
  }
}

/**
 * Settle GitHub auth and then every other answer against the saved env files, and write the
 * scoped env file. The auth check and the write take the same decision, so the file checked
 * is the file written. `agreedKeys` are saved keys the operator already agreed to drop.
 */
async function writeConfiguration(
  config: SetupConfig,
  target: SetupTarget,
  agreedKeys: readonly string[],
  s: ReturnType<typeof spinner>
): Promise<ReturnType<typeof writeScopedEnv>> {
  const { scope, force, repoPath, targetEnvPath } = target;
  const githubKeys = await reconcileGitHubAuth(config, target);
  const decision = await settleSavedAnswers(config, target, [...agreedKeys, ...githubKeys]);

  s.start('Writing configuration...');

  let writeResult: ReturnType<typeof writeScopedEnv>;
  try {
    const envContent = generateEnvContent(config);
    assertEffectiveGitHubAuth(config, envContent, target, decision);
    writeResult = writeScopedEnv(envContent, { scope, repoPath, force, decision });
  } catch (error) {
    s.stop('Failed to write configuration');
    const err = error as NodeJS.ErrnoException;
    const code = err.code ? ` (${err.code})` : '';
    cancel(`Could not write ${targetEnvPath}${code}: ${err.message}`);
    exitSetup(1);
  }

  s.stop('Configuration written');

  return writeResult;
}

/**
 * Save the chosen Pi model through the global config writer when Pi is not the default
 * assistant; as the default, `writeInstallDefaults` already saved it with the default.
 * `loadInstallConfigOrStop` already stopped setup when the file does not load, so a refusal here
 * comes from the write itself (a provider cap admission would refuse, YAML that cannot be
 * patched, I/O). It only warns, since the env file is already written.
 */
async function writePiModelPreference(ai: SetupConfig['ai']): Promise<void> {
  if (!ai.pi || !ai.piModel || ai.defaultAssistant === 'pi') return;
  try {
    await cliWriters.updateGlobalConfig({ assistants: { pi: { model: ai.piModel } } });
    log.info(`Pi model ${ai.piModel} saved to ${getArchonConfigPath()}`);
  } catch (err) {
    // The error names the file and what to change. Surface it so it's not silent.
    const e = err as NodeJS.ErrnoException;
    const code = e.code ? ` (${e.code})` : '';
    log.warning(`Could not write Pi model config: ${e.message}${code}`);
    getLog().warn({ err: e }, 'setup.pi_model_config_write_failed');
  }
}

function reportEnvWrite(writeResult: ReturnType<typeof writeScopedEnv>): void {
  if (writeResult.preservedKeys.length > 0) {
    log.info(
      `Kept ${writeResult.preservedKeys.length} saved value(s): ${writeResult.preservedKeys.join(', ')}`
    );
  }
  if (writeResult.backupPath) {
    log.info(`Backup written to ${writeResult.backupPath}`);
  }
}

/**
 * Say so when the Claude credential the operator just gave is not the one Claude will use, and
 * where the others are set. It only reports: the shell, the other scope's file and a key Pi also
 * reads are the operator's to change. Names and places only, never values.
 */
function warnOverriddenClaudeCredential(ai: SetupConfig['ai'], target: SetupTarget): void {
  const answer = claudeCredentialAnswer(ai);
  if (!answer) return;
  // The written file holds what every earlier question settled. It still contradicts the answer
  // only when the operator chose to keep the saved credential.
  const written = readEnvFile(target.targetEnvPath);
  if (conflictingAnswers([answer], written).length > 0) return;

  const layers = envLayers(target, written);
  const inTheWay = claudeCredentialsInTheWay(layers, target.targetEnvPath, answer);
  if (inTheWay.length === 0) return;

  const ownKey = answer.entries[0]?.[0];
  const given = ownKey ? `the ${answer.label} you entered` : 'your `claude /login` session';
  const inUse = claudeEnvCredential(effectiveEnv(layers));
  const headline = inUse
    ? `Claude will use ${inUse === ownKey ? 'a different ' : ''}${inUse}, not ${given}.`
    : `Claude will not use ${given}.`;
  const saved = ownKey ? ` It is saved as ${ownKey} in ${target.targetEnvPath}.` : '';
  const blocks = inTheWay.map(
    ({ key, places }) =>
      `${key} ${key === ownKey ? 'has another value, or a blank one,' : 'is set'} in:\n` +
      places.map(place => `  - ${place}`).join('\n')
  );
  const advice = [`To use ${given}, remove each key above from every place listed for it.`];
  if (inTheWay.some(({ key }) => key === 'ANTHROPIC_API_KEY')) {
    if (ownKey === 'CLAUDE_API_KEY') {
      advice.push('Or set ANTHROPIC_API_KEY to the key you entered in every place that sets it.');
    }
    advice.push('Pi also reads ANTHROPIC_API_KEY for its Anthropic models.');
  }
  const projectFile = target.scope === 'home' ? archonEnvFiles(target.repoPath).repo : undefined;
  if (projectFile && inTheWay.some(({ places }) => places.includes(projectFile))) {
    advice.push(`${projectFile} applies only in that project.`);
  }
  log.warning([`${headline}${saved}`, ...blocks, ...advice].join('\n'));
}

function configuredProviderNames(ai: SetupConfig['ai']): string[] {
  const aiConfigured: string[] = [];
  // No auth method: the operator may have kept a saved credential of another kind.
  if (ai.claude) aiConfigured.push('Claude');
  if (ai.codex && ai.codexTokens) {
    aiConfigured.push('Codex');
  }
  if (ai.pi) {
    aiConfigured.push(ai.piApiKey ? `Pi (${ai.piApiKeyEnvVar})` : 'Pi');
  }

  return aiConfigured;
}

function showSetupSummary(
  config: SetupConfig,
  scope: NonNullable<SetupOptions['scope']>,
  targetPath: string,
  { skillDirs, projectConfigCreatedPath }: Awaited<ReturnType<typeof installProjectSkill>>
): void {
  const platforms = platformNames(config.platforms);
  const aiConfigured = configuredProviderNames(config.ai);
  const summaryLines = [
    `AI: ${aiConfigured.length > 0 ? aiConfigured.join(', ') : 'None configured'}`,
    `Default: ${config.ai.defaultAssistant ?? 'unset'}${config.ai.defaultModel ? ` (chat model: ${config.ai.defaultModel})` : ''}`,
    `Platforms: ${platforms.length > 0 ? platforms.join(', ') : 'None (CLI + skill only)'}`,
    '',
    `File written (${scope} scope):`,
    `  ${targetPath}`,
  ];

  if (config.platforms.github && config.github) {
    summaryLines.push('');
    summaryLines.push('GitHub Webhook Setup:');
    summaryLines.push(
      `  Use WEBHOOK_SECRET from ${targetPath} in your GitHub webhook configuration.`
    );
  }

  if (skillDirs.length > 0) {
    summaryLines.push('');
    summaryLines.push('Archon skill installed:');
    for (const dir of skillDirs) summaryLines.push(`  ${dir}`);
    if (projectConfigCreatedPath) {
      summaryLines.push('');
      summaryLines.push('Project config created:');
      summaryLines.push(`  ${projectConfigCreatedPath}`);
    }
  }

  note(summaryLines.join('\n'), 'Configuration Complete');
}

async function finishSetup(): Promise<void> {
  note(
    'Other settings you can customize in ~/.archon/.env:\n' +
      '  - PORT (default: 3090)\n' +
      '  - MAX_CONCURRENT_CONVERSATIONS (default: 10)\n' +
      '  - *_STREAMING_MODE (stream | batch per platform)\n\n' +
      'These defaults work well for most users.',
    'Additional Options'
  );

  note(
    'To update Archon:\n' +
      '  Source, quick installer, Homebrew:  archon update\n' +
      '  Docker:  docker pull ghcr.io/coleam00/archon:latest',
    'Update Instructions'
  );

  const runDoctor = await confirm({
    message: 'Run `archon doctor` now to verify your setup?',
    initialValue: true,
  });
  if (!isCancel(runDoctor) && runDoctor) {
    const { doctorCommand } = await import('./doctor');
    const { loadCliEnv } = await import('../load-cli-env');
    await loadCliEnv(process.cwd());
    await doctorCommand();
  }

  outro('Setup complete!');
}

/**
 * Offer to install the Archon skill, and bootstrap `.archon/config.yaml`, in
 * a project the operator names. `projectPath` is that project, or `repoPath`
 * when the operator declines the install.
 */
async function installProjectSkill(
  repoPath: string,
  s: ReturnType<typeof spinner>
): Promise<{
  skillDirs: readonly string[];
  projectPath: string;
  projectConfigCreatedPath: string | null;
}> {
  const shouldCopySkill = await confirm({
    message: 'Install the Archon skill in your project? (recommended)',
    initialValue: true,
  });

  if (isCancel(shouldCopySkill)) cancelSetup();

  let skillDirs: readonly string[] = [];
  let projectPath = repoPath;
  let projectConfigCreatedPath: string | null = null;

  if (shouldCopySkill) {
    const skillTargetRaw = await text({
      message: 'Project path to install the skill:',
      defaultValue: repoPath,
      placeholder: repoPath,
    });

    if (isCancel(skillTargetRaw)) cancelSetup();

    s.start('Installing Archon skill...');
    try {
      skillDirs = await copyArchonSkill(skillTargetRaw);
    } catch (err) {
      s.stop('Archon skill installation failed');
      cancel(`Could not install skill: ${(err as NodeJS.ErrnoException).message}`);
      exitSetup(1);
    }
    s.stop('Archon skill installed');
    projectPath = skillTargetRaw;

    const bootstrapResult = bootstrapProjectConfig(skillTargetRaw);
    if (bootstrapResult.state === 'created') {
      log.info(`Created project config: ${bootstrapResult.path}`);
      projectConfigCreatedPath = bootstrapResult.path;
    } else if (bootstrapResult.state === 'failed') {
      // Non-fatal — log so silent permission errors don't masquerade as a
      // successful setup. The user can hand-create the file later.
      log.warn(`Could not create ${bootstrapResult.path}: ${bootstrapResult.error}`);
    }
  }

  return { skillDirs, projectPath, projectConfigCreatedPath };
}

/**
 * `existing` config text with `docs.path` set, keeping comments and other content. Not
 * written when a real `docs` key already exists, or when the edited text would read back
 * with any other value changed (the editor and the loader's parser can disagree, as on a
 * `%YAML 1.1` sexagesimal number).
 */
function withDocsPath(
  existing: string,
  configPath: string,
  docsPath: string
): { kind: 'written'; text: string } | { kind: 'docs-exists' } | { kind: 'would-change' } {
  // Read as the loader reads it, so aliases, merges and complex keys resolve the same way.
  const current = parseConfigMapping(existing, configPath, 'repo');
  if (Object.hasOwn(current, 'docs')) return { kind: 'docs-exists' };

  const document: Document = parseDocument(existing, { uniqueKeys: false });
  if (document.errors.length > 0) throw document.errors[0];
  if (isScalar(document.contents) && document.contents.value === null) {
    const root = new YAMLMap(document.schema);
    root.commentBefore = document.contents.commentBefore;
    root.comment = document.contents.comment;
    root.spaceBefore = document.contents.spaceBefore;
    document.contents = root;
  }
  const path = new Scalar(docsPath);
  path.type = Scalar.QUOTE_DOUBLE;
  const docs = new YAMLMap(document.schema);
  docs.set('path', path);
  document.set('docs', docs);
  const text = document.toString();
  return yamlTextReadsAs(text, { ...current, docs: { path: docsPath } })
    ? { kind: 'written', text }
    : { kind: 'would-change' };
}

/** Optionally record a non-default docs directory in `<repo>/.archon/config.yaml`. */
export async function configureDocsPath(repoPath: string): Promise<void> {
  const wantsDocsPath = await confirm({
    message: 'Configure a non-default docs directory? (default: docs/)',
    initialValue: false,
  });
  if (isCancel(wantsDocsPath) || !wantsDocsPath) return;

  const docsPath = await text({
    message: 'Where are your project docs? (relative to repo root)',
    placeholder: 'docs/',
  });
  if (isCancel(docsPath) || typeof docsPath !== 'string' || !docsPath.trim()) return;

  try {
    const archonDir = join(repoPath, '.archon');
    mkdirSync(archonDir, { recursive: true });
    const configPath = join(archonDir, 'config.yaml');
    const existing = existsSync(configPath) ? readFileSync(configPath, 'utf-8') : '';
    const updated = withDocsPath(existing, configPath, docsPath.trim());
    if (updated.kind === 'written') {
      writeFileSync(configPath, updated.text);
    } else {
      const reason =
        updated.kind === 'docs-exists'
          ? `A "docs:" key already exists in ${configPath}.`
          : `Adding docs to ${configPath} would change another setting as it reads back.`;
      note(`${reason}\nEdit it manually to set path: ${docsPath.trim()}`, 'Docs path not written');
    }
  } catch (err) {
    cancel(`Could not write docs config: ${(err as NodeJS.ErrnoException).message}`);
    exitSetup(1);
  }
}

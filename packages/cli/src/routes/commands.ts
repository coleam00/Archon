/**
 * One route per non-workflow CLI command: map parsed argv onto the command
 * module and return the exit code. Command modules load lazily so CLI startup
 * stays cheap.
 */
import { realpathSync } from 'fs';
import { resolve } from 'path';
import { BUNDLED_IS_BINARY, BUNDLED_VERSION, getPluginsPath } from '@archon/paths';
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { attachmentCommands, attachmentUsage, isAttachmentVerb } from '../attachment-commands';
import { type CliRouteContext, fail, printHelpFor, printUsageFor } from './context';
import { loadRoute, markDatabaseRouteLoaded, usesDatabaseStore } from './route-loader';
import { operationUsage } from './operator-operations';
import { unknownCommand } from '../dispatch-guards';
import { isPathDirectory } from '../utils/path-directory';
import { readValidationInstall } from '../utils/validation-install';
import type { PackBindingsOptions } from '../commands/pack-target';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import type { CliExit, CommandExit, PlainExit } from '../utils/exit-codes';

export async function runScript({
  subcommand,
  values,
  cwd,
  json,
}: CliRouteContext): Promise<PlainExit> {
  if (subcommand !== 'types' && subcommand !== 'preload')
    return await fail(
      json,
      'Usage: archon script types [--out <file>] [--check]\n       archon script preload --out <file> [--check]'
    );
  const { scriptTypesCommand, scriptPreloadCommand } = await loadRoute(
    () => import('../commands/script-types'),
    { providers: false }
  );
  const run = subcommand === 'types' ? scriptTypesCommand : scriptPreloadCommand;
  return await run(cwd, {
    json,
    check: values.check === true,
    out: typeof values.out === 'string' ? values.out : undefined,
  });
}

export async function runForge({
  subcommand,
  values,
  forgeTrustedEnv,
}: CliRouteContext): Promise<CommandExit<'forge'>> {
  const { forgeCommand } = await loadRoute(() => import('../commands/forge'));
  return await forgeCommand(subcommand, {
    data: typeof values.data === 'string' ? values.data : undefined,
    dataFile: typeof values['data-file'] === 'string' ? values['data-file'] : undefined,
    trustedEnv: forgeTrustedEnv,
  });
}

// `archon continue` was removed (#2846). Routed before the git gate so stale
// invocations get the replacement pointer in any directory.
export async function runRemovedContinue({ json }: CliRouteContext): Promise<PlainExit> {
  return await fail(
    json,
    "Removed: 'archon continue' inferred a run from a branch name.\n" +
      'Use: archon workflow run --workflow <name> --project <project> --adopt <run-id> --message <input>\n' +
      'Find a prior run id with: archon workflow runs --open (or workflow get <run-id>)'
  );
}

export async function runProvider({
  subcommand,
  positionals,
}: CliRouteContext): Promise<PlainExit> {
  const { providerCommand } = await loadRoute(() => import('../commands/provider'), {
    providers: false,
  });
  return await providerCommand(subcommand, positionals.slice(2), {
    pluginsDir: getPluginsPath(),
    archonVersion: BUNDLED_VERSION,
  });
}

export async function runPlugin({
  subcommand,
  positionals,
  values,
  cwd,
  json,
}: CliRouteContext): Promise<PlainExit> {
  const { pluginCommand } = await loadRoute(() => import('../commands/plugin'), {
    providers: false,
  });
  const { getArchonVersion } = await loadRoute(() => import('../utils/archon-version'), {
    providers: false,
  });
  const env = {
    // The trusted plugins directory forge and workflow-pack discovery read, so repo
    // env cannot redirect where an install lands.
    configPath: getArchonConfigPath(),
    pluginsDir: getPluginsPath(),
    archonVersion: await getArchonVersion(),
    projectDir: cwd,
  };
  return await pluginCommand(subcommand, positionals.slice(2), env, {
    json,
    updates: values.updates === true,
    ...(typeof values.kind === 'string' ? { kind: values.kind } : {}),
  });
}

/** The `pack` flags as `packCommand` reads them, from the parsed command line. */
function packOptions({
  values,
  cwd,
  json,
}: Pick<CliRouteContext, 'values' | 'cwd' | 'json'>): PackBindingsOptions {
  const text = (name: string): string | undefined => {
    const value = values[name];
    return typeof value === 'string' ? value : undefined;
  };
  return {
    // Omitted, `pack bindings` chooses the checkout of --repo around the current directory.
    cwd: text('cwd') === undefined ? undefined : cwd,
    repo: text('repo'),
    host: text('host'),
    runAs: text('run-as'),
    out: text('out'),
    config: text('config'),
    workflowSource: text('workflow-source'),
    only: text('only'),
    labellers: text('labellers'),
    source: text('source'),
    force: values.force === true,
    apply: values.apply === true,
    schedule: values.schedule === true,
    dryRun: values['dry-run'] === true,
    json,
  };
}

/** `schedules` is the scheduler `bindings --apply` uses; by default this host's. */
export async function runPack(
  context: CliRouteContext,
  schedules: NativeScheduleOptions = {}
): Promise<PlainExit> {
  const { subcommand, positionals } = context;
  const options = packOptions(context);
  // The graph resolves each run-ended file's project from the codebase records, bindings
  // without --run-as read the CLI user's record, and an apply that installs a timer checks
  // its run-as user.
  const readsDatabase =
    subcommand === 'graph' ||
    (subcommand === 'bindings' && (options.runAs === undefined || options.apply === true));
  const { packCommand } = await loadRoute(() => import('../commands/pack'), {
    database: readsDatabase && (await usesDatabaseStore()),
  });
  await packCommand(subcommand, positionals.slice(2), options, schedules);
  return 0;
}

export async function runState({
  subcommand,
  positionals,
  values,
  cwd,
}: CliRouteContext): Promise<CommandExit<'state'>> {
  const database = await usesDatabaseStore();
  const { stateCommand } = await loadRoute(() => import('../commands/state'), { database });
  const { createCliCommandHost } = await import('../utils/command-host');
  const { loadOpenedStoreKind } = await import('@archon/core/config/store-selection');
  const storeKind = await loadOpenedStoreKind();
  return await stateCommand(
    await createCliCommandHost(),
    subcommand,
    positionals.slice(2),
    {
      cwd,
      ...(typeof values['if-revision'] === 'string' ? { ifRevision: values['if-revision'] } : {}),
      ...(typeof values.limit === 'string' ? { limit: values.limit } : {}),
      ...(typeof values.prefix === 'string' ? { prefix: values.prefix } : {}),
      ...(typeof values.project === 'string' ? { project: values.project } : {}),
      ...(values.install === true ? { install: true } : {}),
      ...(values.raw === true ? { raw: true } : {}),
      ...(values.values === true ? { values: true } : {}),
      ...(values.lease === true ? { lease: true } : {}),
      ...(values['release-lease'] === true ? { releaseLease: true } : {}),
      ...(values.held === true ? { held: true } : {}),
    },
    { storeKind }
  );
}

export async function runHome(ctx: CliRouteContext): Promise<CliExit> {
  const { subcommand, positionals, json } = ctx;
  // Opens no store: the backup copies the SQLite file, and the store kind comes from the
  // config and DATABASE_URL, so PostgreSQL and the file store get the backup's own refusal.
  if (subcommand === 'backup-schedule')
    return await (
      await loadRoute(() => import('../commands/home-backup-schedule'), { providers: false })
    ).homeBackupScheduleCommand(positionals.slice(2), ctx.values);
  if (subcommand !== 'status' || positionals[2] !== undefined)
    return await fail(
      json,
      'Usage: archon home <status|backup|backups|restore|compact|recreate-tables|backup-schedule> [--json]'
    );
  const { homeStatusCommand } = await loadRoute(() => import('../commands/home-status'), {
    providers: false,
  });
  // Not createCliWorkflowHost: opening the store as hosts do creates, migrates or recovers it.
  const [{ openStoreForInspection }, { DatabaseSchemaNotCurrentError }] = await Promise.all([
    import('@archon/core/services/cleanup/store-inspection'),
    import('@archon/core/db/adapters/read-only'),
  ]);
  // Closes the read-only connection when the command ends.
  markDatabaseRouteLoaded();
  let inspection;
  try {
    inspection = await openStoreForInspection();
  } catch (error) {
    if (error instanceof DatabaseSchemaNotCurrentError)
      return await fail(json, `Error: ${error.message}`);
    throw error;
  }
  if ('absent' in inspection)
    return await fail(
      json,
      `Error: no store at ${inspection.absent}, so this home has recorded no runs yet. This command reads only and does not create one.`
    );
  return await homeStatusCommand(inspection, { json: json === true });
}

export async function runMetrics(ctx: CliRouteContext): Promise<CommandExit<'metrics'>> {
  const { positionals, values } = ctx;
  const { metricsCommand } = await loadRoute(() => import('../commands/metrics'), {
    database: await usesDatabaseStore(),
  });
  const { createCliCommandHost } = await import('../utils/command-host');
  if (positionals[2] !== undefined) {
    return await fail(
      values.json === true,
      'Usage: archon metrics [name] [--since <40m|7d|24h|2w|ISO>] [--until <ISO>] [--subject <s>] [--by-model <node> | [--compare <ISO>] [--by-dimension <key>]] [--project <id|name|key>] [--json]'
    );
  }
  const option = (key: string): string | undefined =>
    typeof values[key] === 'string' ? values[key] : undefined;
  return await metricsCommand(await createCliCommandHost(), positionals[1], {
    since: option('since'),
    until: option('until'),
    subject: option('subject'),
    compare: option('compare'),
    byModel: option('by-model'),
    byDimension: option('by-dimension'),
    project: option('project'),
    json: values.json === true,
  });
}

export async function runTracker({
  subcommand,
  positionals,
  json,
  forgeTrustedEnv,
}: CliRouteContext): Promise<PlainExit> {
  // `tracker release --project <key>` is an operator operation, routed from its declaration
  // before this; whatever reaches here is `tracker sync` or selected nothing.
  if (subcommand !== 'sync' || positionals[2] !== undefined)
    return await fail(
      json,
      [
        'Usage: archon tracker sync [--json]',
        operationUsage(operatorDeclarations.trackerRelease.cli),
      ].join('\n')
    );
  const { trackerSyncCommand, syncConfiguredProjects } = await loadRoute(
    () => import('../commands/tracker'),
    { database: true }
  );
  return await trackerSyncCommand({
    json: json === true,
    sync: () => syncConfiguredProjects(forgeTrustedEnv),
  });
}

export async function runTrigger({
  subcommand,
  positionals,
  values,
  forgeTrustedEnv,
}: CliRouteContext): Promise<PlainExit> {
  const { cliTriggerCommand } = await loadRoute(() => import('../commands/trigger'), {
    database: await usesDatabaseStore(),
  });
  const status = await cliTriggerCommand(
    subcommand,
    positionals.slice(2),
    {
      binding: typeof values.binding === 'string' ? values.binding : undefined,
      rule: typeof values.rule === 'string' ? values.rule : undefined,
      project: typeof values.project === 'string' ? values.project : undefined,
      config: typeof values.config === 'string' ? values.config : undefined,
      model: Array.isArray(values.model) ? (values.model as string[]) : undefined,
      host: typeof values.host === 'string' ? values.host : undefined,
      owner: typeof values.owner === 'string' ? values.owner : undefined,
      deliveryId: typeof values['delivery-id'] === 'string' ? values['delivery-id'] : undefined,
      inputs: typeof values.inputs === 'string' ? values.inputs : undefined,
      input: Array.isArray(values.input) ? values.input : undefined,
      item: typeof values.item === 'string' ? values.item : undefined,
      noItem: values['no-item'] === true,
      priority: values.priority === true,
      limit: typeof values.limit === 'string' ? values.limit : undefined,
      yes: values.yes === true,
      requireBindings: values['require-bindings'] === true,
    },
    {
      forgeTrustedEnv,
      executorHost:
        subcommand === 'execute' && typeof values.host === 'string' ? values.host : undefined,
    }
  );
  // `trigger check` and `trigger drain` return their status after printing their report; the
  // other actions throw.
  return status ?? 0;
}

/** `archon event list` is an operator operation, routed from its declaration before this. */
export async function runEvent({
  positionals,
  values,
  cwd,
  json,
}: CliRouteContext): Promise<PlainExit> {
  // The files and the plugins that check them; no store is opened.
  const { eventCommand } = await loadRoute(() => import('../commands/event'), { providers: false });
  const text = (name: string): string | undefined => {
    const value = values[name];
    return typeof value === 'string' ? value : undefined;
  };
  const path = (name: string): string | undefined => {
    const value = text(name);
    return value === undefined ? undefined : resolve(cwd, value);
  };
  return await eventCommand(positionals.slice(1), {
    json,
    source: text('source'),
    labels: Array.isArray(values.label) ? (values.label as string[]) : undefined,
    labellers: text('labellers'),
    noLabel: values['no-label'] === true,
    noLabellers: values['no-labellers'] === true,
    every: text('every'),
    noObserve: values['no-observe'] === true,
    config: path('config'),
    from: path('from'),
    dryRun: values['dry-run'] === true,
  });
}

export async function runUpdate({ values, forgeTrustedEnv }: CliRouteContext): Promise<PlainExit> {
  const { getArchonHome } = await import('@archon/paths');
  const { updateFromCommandLine } = await import('../commands/update-entry');
  const { getArchonVersion } = await import('../utils/archon-version');
  return await updateFromCommandLine(
    values,
    getArchonHome(),
    {
      env: process.env,
      // Real paths: the file a release update replaces, reached through any link to it, and
      // the directory the CLI loaded its environment from (cli.ts).
      execPath: realpathSync(process.execPath),
      isBinary: BUNDLED_IS_BINARY,
      version: await getArchonVersion(),
      cwd: realpathSync(process.cwd()),
    },
    async archon => {
      const { connectUpdateDeps } = await loadRoute(() => import('../commands/update-deps'), {
        database: true,
      });
      return connectUpdateDeps(archon, forgeTrustedEnv);
    }
  );
}

export async function runVersion(): Promise<PlainExit> {
  const { versionCommand } = await import('../commands/version');
  await versionCommand();
  return 0;
}

export async function runHelp({ positionals }: CliRouteContext): Promise<PlainExit> {
  // `archon help <cmd> [<subcmd>]` prints what `archon <cmd> [<subcmd>] --help` does.
  await printHelpFor(positionals.slice(1));
  return 0;
}

export async function runChat({
  values,
  positionals,
  cwd,
  forgeTrustedEnv,
}: CliRouteContext): Promise<CommandExit<'chat'>> {
  const chatMessage = positionals.slice(1).join(' ');
  if (!chatMessage)
    return await fail(false, 'Usage: archon chat [--project <id|name|key>] <message>');
  const [{ chatCommand }, { cliChatOperatorDeps }] = await loadRoute(
    () => Promise.all([import('../commands/chat'), import('../commands/operator-operations')]),
    { database: true }
  );
  const { host, operatorDeps } = await cliChatOperatorDeps(cwd, forgeTrustedEnv);
  return chatCommand(chatMessage, host, operatorDeps, cwd, values.project as string | undefined);
}

export async function runSetup({ values, cwd, inheritedEnv }: CliRouteContext): Promise<PlainExit> {
  const rawScope = values.scope as string | undefined;
  if (rawScope !== undefined && rawScope !== 'home' && rawScope !== 'project') {
    return await fail(false, `Error: Invalid --scope: "${rawScope}". Must be "home" or "project".`);
  }
  const scope: 'home' | 'project' = rawScope ?? 'home';
  const forceFlag = (values.force as boolean | undefined) ?? false;
  // For --scope project, resolve to the git repo root so running from a
  // subdirectory writes to <repo-root>/.archon/.env (what loadArchonEnv
  // reads at boot) — not <subdir>/.archon/.env.
  let repoPath = cwd;
  if (scope === 'project') {
    const git = await import('@archon/git');
    const repoRoot = await git.findRepoRoot(cwd);
    if (!repoRoot) {
      return await fail(
        false,
        [
          'Error: --scope project requires running from inside a git repository.',
          'Run from the repo root, pass --cwd <repo>, or use --scope home.',
        ].join('\n')
      );
    }
    repoPath = repoRoot;
  }
  const { setupCommand } = await loadRoute(() => import('../commands/setup'), {
    database: true,
  });
  const providers = (values.providers as string | undefined) ?? process.env.ARCHON_PROVIDERS;
  return await setupCommand({
    inheritedEnv,
    spawn: values.spawn as boolean | undefined,
    repoPath,
    scope,
    force: forceFlag,
    ...(providers !== undefined
      ? {
          providers: providers
            .split(',')
            .map(id => id.trim())
            .filter(Boolean),
        }
      : {}),
  });
}

export async function runProject({ positionals, json }: CliRouteContext): Promise<PlainExit> {
  const { projectCommand } = await loadRoute(() => import('../commands/project'), {
    // `project config` validates assistant settings and resolves tier defaults
    // against the provider registry, as the server does.
    ...(positionals[1] === 'config' ? {} : { providers: false as const }),
    database: await usesDatabaseStore(),
  });
  return await projectCommand(positionals.slice(1), { json });
}

export async function runUser({
  subcommand,
  positionals,
  values,
}: CliRouteContext): Promise<PlainExit> {
  const { userListCommand, userRoleCommand, userLinkCommand } = await loadRoute(
    () => import('../commands/user'),
    { database: true }
  );
  switch (subcommand) {
    case 'list':
      if (positionals.length !== 2) return await fail(false, 'Usage: archon user list');
      await userListCommand();
      return 0;
    case 'role':
      if (positionals.length !== 4) {
        const { userRoleSchema } = await import('@archon/core/schemas/user');
        return await fail(
          false,
          `Usage: archon user role <id> <${userRoleSchema.options.join('|')}>`
        );
      }
      await userRoleCommand(positionals[2] ?? '', positionals[3] ?? '');
      return 0;
    case 'link':
      if (positionals.length !== 4) {
        return await fail(
          false,
          'Usage: archon user link <user-id> <platform>:<platform-user-id> [--move]'
        );
      }
      await userLinkCommand(positionals[2] ?? '', positionals[3] ?? '', Boolean(values.move));
      return 0;
    default:
      return await fail(false, 'Usage: archon user <list|role|link>');
  }
}

export async function runIsolation({
  subcommand,
  positionals,
  values,
  json,
}: CliRouteContext): Promise<CliExit> {
  if (subcommand === 'cleanup' && positionals[2] === 'schedule') {
    // The timer commands never open the store, but install refuses a file-store install:
    // the merged cleanup is SQL-only, so every pass it schedules would fail.
    const { isolationCleanupScheduleCommand } = await loadRoute(
      () => import('../commands/isolation-schedule'),
      { providers: false, database: positionals[3] === 'install' }
    );
    return await isolationCleanupScheduleCommand(positionals.slice(3), values);
  }
  // `isolation list`, `isolation cleanup --days <n> | --merged` and `isolation complete` are
  // operator operations, routed from their declarations before this; whatever reaches here
  // selected none of them.
  const { isolationList, isolationCleanupStale, isolationCleanupMerged, isolationComplete } =
    operatorDeclarations;
  const problem =
    subcommand === 'cleanup'
      ? 'Choose a cleanup: by age with --days <n>, or merged worktrees with --merged.'
      : subcommand === undefined
        ? 'Missing isolation subcommand'
        : `Unknown isolation subcommand: ${subcommand}`;
  return await fail(
    json,
    [
      problem,
      ...[isolationList, isolationCleanupStale, isolationCleanupMerged, isolationComplete].map(
        ({ cli }) => operationUsage(cli)
      ),
    ].join('\n')
  );
}

export async function runValidate({
  subcommand,
  positionals,
  values,
  cwd,
  effectiveCwd,
  json,
  forgeTrustedEnv,
}: CliRouteContext): Promise<PlainExit> {
  const { validateWorkflowsCommand, validateCommandsCommand } = await loadRoute(
    () => import('../commands/validate')
  );
  switch (subcommand) {
    case 'workflows': {
      // Resolved against the process cwd, not --cwd.
      const flag = values['workflow-source'];
      const source = typeof flag === 'string' ? resolve(flag) : undefined;
      if (source !== undefined && !(await isPathDirectory(source))) {
        return await fail(json, `Error: --workflow-source is not a directory: ${source}`);
      }
      const all = values.all === true;
      if (all && (positionals[2] || source !== undefined)) {
        return await fail(
          json,
          'Error: --all checks every workflow, so it takes no workflow name and no --workflow-source'
        );
      }
      return await validateWorkflowsCommand(
        effectiveCwd,
        positionals[2],
        json,
        forgeTrustedEnv,
        cwd,
        source,
        await readValidationInstall(),
        all
      );
    }

    case 'commands':
      return await validateCommandsCommand(effectiveCwd, positionals[2], json);

    default: {
      const problem =
        subcommand === undefined
          ? 'Missing validate target'
          : `Unknown validate target: ${subcommand}`;
      return await fail(json, `${problem}\nAvailable: workflows, commands`);
    }
  }
}

export async function runServe({ values }: CliRouteContext): Promise<CliExit> {
  const servePort = values.port !== undefined ? Number(values.port) : undefined;
  const downloadOnly = Boolean(values['download-only']);
  const noWake = values['no-wake'] === true;
  const { serveCommand } = await import('../commands/serve');
  return await serveCommand({ port: servePort, downloadOnly, noWake });
}

export async function runDoctor(ctx: CliRouteContext): Promise<CliExit> {
  const { cwd, values, json, inheritedEnv } = ctx;
  if (!(await isPathDirectory(cwd))) {
    return await fail(json, `Error: Not an existing directory: ${cwd}`);
  }
  if (values.cwd !== undefined && cwd !== process.cwd()) {
    const { doctorInDirectory } = await import('../commands/doctor-in-directory');
    return await doctorInDirectory(cwd, values, inheritedEnv);
  }
  const { doctorCommand } = await loadRoute(() => import('../commands/doctor'), {
    database: true,
  });
  return await doctorCommand({ json });
}

export async function runAuth({ subcommand }: CliRouteContext): Promise<PlainExit> {
  switch (subcommand) {
    case 'github': {
      const { authGithubCommand } = await loadRoute(() => import('../commands/auth'), {
        database: true,
      });
      return await authGithubCommand();
    }
    default: {
      const problem =
        subcommand === undefined
          ? 'Missing auth subcommand'
          : `Unknown auth subcommand: ${subcommand}`;
      return await fail(false, `${problem}\nAvailable: github`);
    }
  }
}

type AiCommands = typeof import('../commands/ai');

export async function runAi(ctx: CliRouteContext): Promise<PlainExit> {
  const { subcommand, positionals, values, json } = ctx;
  const ai = await loadRoute(() => import('../commands/ai'), { database: true });
  const name = typeof values.name === 'string' ? values.name : undefined;
  switch (subcommand) {
    case 'key': {
      if (positionals[2] !== 'set') {
        return await fail(json, 'Usage: archon ai key set <vendor> --name <name>');
      }
      return await ai.aiKeySetCommand(positionals[3], name);
    }
    case 'logout':
      return await ai.aiLogoutCommand(positionals[2], name);
    case 'login':
      return await ai.aiLoginCommand(positionals[2], { name, token: values.token === true });
    case 'tier':
      return await runAiTier(ctx, ai);
    case 'alias':
      return await runAiAlias(ctx, ai);
    case 'capacity': {
      const action = positionals[2];
      if (action === undefined || action === 'list') return await ai.aiCapacityListCommand(json);
      return await fail(json, 'Usage: archon ai capacity [list] [--json]');
    }
    case 'default':
      return await ai.aiDefaultCommand(
        positionals[2],
        positionals[3],
        values.scope as string | undefined
      );
    default: {
      const problem =
        subcommand === undefined ? 'Missing ai subcommand' : `Unknown ai subcommand: ${subcommand}`;
      return await fail(
        json,
        `${problem}\nAvailable: key set <vendor> --name <n>, login <vendor> --name <n> [--token], logout <vendor> --name <n> (list them with: archon credential list), tier set|list|unset, alias set|list|unset, capacity [list], default <provider> [<model>]`
      );
    }
  }
}

async function runAiTier(
  { positionals, values, json }: CliRouteContext,
  ai: AiCommands
): Promise<PlainExit> {
  const scopeFlag = values.scope as string | undefined;
  switch (positionals[2]) {
    case 'set':
      return await ai.aiTierSetCommand(
        positionals[3],
        positionals[4],
        positionals[5],
        values.effort as string | undefined,
        scopeFlag
      );
    case 'list':
      return await ai.aiTierListCommand(json);
    case 'unset':
      return await ai.aiTierUnsetCommand(positionals[3], scopeFlag);
    default:
      return await fail(
        json,
        'Usage: archon ai tier set <small|medium|large> <provider> <model> [--effort <e>] [--scope user|install] | tier list [--json] | tier unset <tier> [--scope user|install]'
      );
  }
}

async function runAiAlias(
  { positionals, values, json }: CliRouteContext,
  ai: AiCommands
): Promise<PlainExit> {
  const scopeFlag = values.scope as string | undefined;
  switch (positionals[2]) {
    case 'set':
      return await ai.aiAliasSetCommand(
        positionals[3],
        positionals[4],
        positionals[5],
        values.effort as string | undefined,
        scopeFlag
      );
    case 'list':
      return await ai.aiAliasListCommand(json);
    case 'unset':
      return await ai.aiAliasUnsetCommand(positionals[3], scopeFlag);
    default:
      return await fail(
        json,
        'Usage: archon ai alias set <@name> <provider> <model> [--effort <e>] [--scope user|install] | alias list [--json] | alias unset <@name> [--scope user|install]'
      );
  }
}

export async function runTelemetry({ subcommand }: CliRouteContext): Promise<PlainExit> {
  const { telemetryStatusCommand, telemetryResetCommand, telemetryWorkflowNoMatchCommand } =
    await loadRoute(() => import('../commands/telemetry'), { providers: false });
  switch (subcommand) {
    case 'status':
      return telemetryStatusCommand();
    case 'reset':
      return telemetryResetCommand();
    case 'no-match':
      return telemetryWorkflowNoMatchCommand();
    default: {
      const problem =
        subcommand === undefined
          ? 'Missing telemetry subcommand'
          : `Unknown telemetry subcommand: ${subcommand}`;
      return await fail(false, `${problem}\nAvailable: status, reset, no-match`);
    }
  }
}

export async function runSkill({
  subcommand,
  positionals,
  values,
  cwd,
}: CliRouteContext): Promise<PlainExit> {
  if (!isAttachmentVerb('skill', subcommand)) {
    const problem =
      subcommand === undefined
        ? 'Missing skill subcommand'
        : `Unknown skill subcommand: ${subcommand}`;
    const available = Object.keys(attachmentCommands.skill).join(', ');
    return await fail(false, `${problem}\nAvailable: ${available}`);
  }
  const { attentionSkillExportCommand, packSkillInstallCommand, skillInstallCommand } =
    await loadRoute(() => import('../commands/skill'), { providers: false });
  if (subcommand === 'export') {
    if (positionals.length > 2 || typeof values.out !== 'string') {
      return await fail(false, attachmentUsage('skill'));
    }
    return await attentionSkillExportCommand(resolve(values.out));
  }
  if (positionals.length > 3) {
    return await fail(false, attachmentUsage('skill'));
  }
  const targetArg = positionals[2];
  const targetPath = targetArg ? resolve(targetArg) : cwd;
  if (typeof values.pack === 'string') {
    // The trusted plugins directory, as `archon plugin` uses, so repo env cannot redirect it.
    return await packSkillInstallCommand(values.pack, targetPath, getPluginsPath());
  }
  return await skillInstallCommand(targetPath);
}

export async function runUnknownCommand({ command, json }: CliRouteContext): Promise<PlainExit> {
  // A declared command no route serves: the pre-dispatch guard refuses undeclared words.
  const problem = unknownCommand(command);
  // Usage goes to stdout, where --json prints only its one document.
  await fail(json, problem);
  if (!json) await printUsageFor();
  return 1;
}

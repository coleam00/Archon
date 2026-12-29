import { redactCredentialValues } from '@archon/paths/credential-redaction';
import type { SETTING_SOURCES } from '@archon/paths/skills';
import type { ResolvedWorkflowPolicy } from './schemas/run-config';
import type { RunCredentialSource } from './run-preflight';
/**
 * Workflow dependency injection types.
 *
 * Defines narrow interfaces for what the workflow engine needs from external systems.
 * Callers in @archon/core satisfy these structurally — no adapter wrappers needed.
 *
 * Provider types are imported directly from @archon/provider-contract.
 */
import type {
  CredentialStatus,
  ProviderDefaults,
  ProviderDescriptor,
  ProviderRegistry,
  StoredCredentialKind,
} from '@archon/provider-contract';
import type { IWorkflowStore, WorkflowStoreKind } from './store';
import type { EffortLevel, WebSearchMode } from './schemas';
import type { WorkflowRun } from './schemas/workflow-run';
import type { WorktreeDisposition } from './schemas/terminal-record';
import type { OffBranch } from './schemas/start-checkout';
import type {
  AsksCheckout,
  LinkedRunEndedStart,
  SourceReceiptAcceptance,
} from './schemas/resource-start';
import type { RunCompletedOutcome } from './schemas';
import type { JsonValue } from './output-ref';
import type { TriggerFileReport } from './schemas/run-metadata';
import type { OutcomeForm } from './completed-outcome';
import type {
  IAgentProvider,
  ProviderChunk,
  ProviderEvent,
  ProviderDefaultsMap,
  ProviderModelCatalog,
  UserCredentialDelivery,
} from '@archon/provider-contract';
import type { UserAiPrefsLayer } from './base-ai-profile';
import type { RawAliasesConfig, RawTiersConfig } from './model-validation';
import type {
  WorkflowRunConfigLayer,
  WorkflowRunConfigMetadata,
  WorkflowRunConfigSource,
} from './schemas/run-config';

// Older builds wrote these; resume still removes them.
const LEGACY_CODEX_AUTH_JSON_RELATIVE_PATH = 'codex-home/auth.json';
const LEGACY_PI_AUTH_JSON_RELATIVE_PATH = 'pi-home/auth.json';
export const LEGACY_PROVIDER_CREDENTIAL_RELATIVE_PATHS = [
  LEGACY_CODEX_AUTH_JSON_RELATIVE_PATH,
  LEGACY_PI_AUTH_JSON_RELATIVE_PATH,
] as const;

// ---------------------------------------------------------------------------
// Platform message metadata
// ---------------------------------------------------------------------------

export interface WorkflowMessageMetadata {
  category?:
    | 'tool_call_formatted'
    | 'workflow_status'
    | 'workflow_dispatch_status'
    | 'isolation_context'
    | 'workflow_result'
    /** Marks where a chat reply the operator stopped was cut off. */
    | 'chat_interrupted';
  segment?: 'new' | 'auto';
  workflowDispatch?: { workerConversationId: string; workflowName: string };
  workflowResult?: { workflowName: string; runId: string };
  /**
   * The message relays an agent node's own text, which the engine also records as
   * `agent_message_chunk` provider events under `stepName`. A reader that shows those
   * events can leave the message out instead of drawing the text twice. Engine notices,
   * warnings and failures never carry it.
   */
  nodeText?: { stepName: string };
  /**
   * Every other engine send carries this instead of `nodeText`: the workflow engine stamps
   * it on each message it sends, so a reader that finds either key knows the run marks its
   * relays, and that an unmarked message is not one.
   */
  engineNotice?: true;
}

// ---------------------------------------------------------------------------
// Narrow platform interface (subset of IPlatformAdapter)
// ---------------------------------------------------------------------------

/**
 * What an adapter can render as a structured event: a provider's tool call or its
 * update, a turn's result (for its session id), a status line, or a workflow dispatch.
 */
export type PlatformStructuredEvent =
  | Extract<ProviderEvent, { type: 'tool_call' | 'tool_call_update' }>
  | Extract<ProviderChunk, { type: 'result' }>
  | { type: 'system_status'; content: string }
  | { type: 'workflow_dispatch'; workerConversationId: string; workflowName: string };

export interface IWorkflowPlatform {
  sendMessage(
    conversationId: string,
    message: string,
    metadata?: WorkflowMessageMetadata
  ): Promise<void>;
  getStreamingMode(): 'stream' | 'batch';
  getPlatformType(): string;
  /**
   * Optional: how an operator types a run operation (`resume --run <id>`, `abandon --run <id>`) on
   * this surface. Absent means the CLI's `archon workflow <command>`: chat has no
   * commands that operate runs, so a chat surface names the CLI.
   */
  formatWorkflowCommand?(command: string): string;
  /**
   * Optional: how an operator types the chat command `/workflow <command>` (`list`,
   * `run <name>`) on this surface. Absent means `/workflow <command>`, the chat grammar
   * the core command handler parses. Slack overrides it with its `/archon-workflow`.
   */
  formatWorkflowChatCommand?(command: string): string;
  /**
   * Optional: how an operator chooses the project, as whole sentences, on a surface where every
   * message opens a new conversation, so neither a reply nor `/setproject` can choose it.
   * Replies to any message and the assistant's prompt show it, so it cannot refer to "this" command.
   * Absent means the conversation persists and both work.
   */
  readonly projectChoice?: string;
  sendStructuredEvent?(conversationId: string, event: PlatformStructuredEvent): Promise<void>;
  emitRetract?(conversationId: string): Promise<void>;
  /** Set by surfaces whose threads anyone may read (such as GitHub issues/PRs). */
  readonly capabilities?: WorkflowPlatformCapabilities;
}

/** Capabilities a platform surface declares to core and the workflow engine. */
export interface WorkflowPlatformCapabilities {
  /**
   * Anyone may be able to read this platform's threads, so a failure or refusal shows only
   * what its raiser marked public. Undeclared means private: the full message is shown.
   */
  readonly publicThreads?: true;
  readonly [key: string]: unknown;
}

/** Whether a surface's threads may be read by anyone (such as GitHub issues/PRs). */
export function isPublicThreadSurface(surface: Pick<IWorkflowPlatform, 'capabilities'>): boolean {
  return surface.capabilities?.publicThreads === true;
}

/** A failure line for a thread anyone may read: `sentence`, masked, and where the rest is. */
export function publicFailureLine(sentence: string): string {
  return `⚠️ ${redactCredentialValues(sentence)} The server log has the details.`;
}

/** Format a failure message for `platform`, using `publicSentence` on public-thread surfaces. */
export function formatFailureMessage(
  platform: Pick<IWorkflowPlatform, 'capabilities'>,
  fullMsg: string,
  publicSentence: string
): string {
  return isPublicThreadSurface(platform) ? publicFailureLine(publicSentence) : fullMsg;
}

/** The part of a surface that decides how an operator types a workflow command there. */
export type WorkflowCommandSurface = Pick<
  IWorkflowPlatform,
  'formatWorkflowCommand' | 'formatWorkflowChatCommand' | 'projectChoice'
>;

/**
 * Spell a run operation (`resume --run <id>`, `abandon --run <id>`) the way the surface rendering the
 * message accepts it. A surface without its own spelling gets the CLI's
 * `archon workflow <command>`; this is the one place that fallback lives.
 */
export function spellWorkflowCommand(surface: WorkflowCommandSurface, command: string): string {
  return surface.formatWorkflowCommand?.(command) ?? `archon workflow ${command}`;
}

/**
 * Spell a run operation on run `runId` for the surface rendering the message. The operator
 * table's run operations take their run by the exact id, as a flag, on every surface, so a
 * short id or a positional never reaches them.
 */
export function spellRunCommand(
  surface: WorkflowCommandSurface,
  verb: 'cancel' | 'abandon' | 'resume' | 'restart' | 'end-turn' | 'release-container',
  runId: string
): string {
  return spellWorkflowCommand(surface, `${verb} --run ${runId}`);
}

/**
 * Spell the chat command `/workflow <command>` (`list`, `run <name>`) for the surface
 * rendering the message. Chat help, usage and hints about chat commands use this; a run
 * operation uses `spellWorkflowCommand`.
 */
export function spellWorkflowChatCommand(surface: WorkflowCommandSurface, command: string): string {
  return surface.formatWorkflowChatCommand?.(command) ?? `/workflow ${command}`;
}

/**
 * Say how to choose the project for the chat command `/workflow <command>`, which was sent in a
 * conversation that has none.
 */
export function spellProjectChoice(surface: WorkflowCommandSurface, command: string): string {
  return (
    surface.projectChoice ??
    `Reply with the project name, or choose one with \`/setproject <name>\` and then use: ${spellWorkflowChatCommand(surface, command)}`
  );
}

/**
 * How an operator types a workflow command in the CLI. The CLI's platform adapter, its
 * renderers, and every other surface that prints a CLI command (the attention text the
 * server serves) share this one spelling rather than each restating it.
 */
export const CLI_WORKFLOW_SURFACE: Required<WorkflowCommandSurface> = {
  formatWorkflowCommand: command => `archon workflow ${command}`,
  // `archon chat` takes chat commands in the chat grammar.
  formatWorkflowChatCommand: command => `/workflow ${command}`,
  projectChoice:
    'Each `archon chat` call is a new conversation, so name the project on the call that needs it: ' +
    '`archon chat --project <id|name|key> "<message>"`. ' +
    '`archon project list` shows the registered projects, and ' +
    '`archon project add --path <dir>` registers one.',
};

/**
 * The notice for a run released because this host could not read its source (#4209).
 * Continuation never selects a released container run, so that one is resumed by hand.
 */
export function sourceReleaseNotice(
  surface: WorkflowCommandSurface & Partial<Pick<IWorkflowPlatform, 'capabilities'>>,
  runId: string,
  release: { path?: string; nodeId?: string; container: boolean }
): string {
  const showPath = release.path !== undefined && !isPublicThreadSurface(surface);
  return (
    `⏸️ Run paused, not failed: this host could not read its frozen source${
      showPath ? ` at ${release.path}` : ''
    }${release.nodeId !== undefined ? ` for node '${release.nodeId}'` : ''}. ${
      release.container
        ? 'A container run is not continued automatically; resume it by hand.'
        : 'A host that can read it continues the run on its next continuation scan.'
    }\n` +
    `Resume: \`${spellRunCommand(surface, 'resume', runId)}\` | ` +
    `Abandon: \`${spellRunCommand(surface, 'abandon', runId)}\``
  );
}

// ---------------------------------------------------------------------------
// Narrow config interface (subset of MergedConfig)
// ---------------------------------------------------------------------------

export interface WorkflowConfig {
  /** Default assistant provider (validated against provider registry at runtime) */
  assistant: string | undefined;
  baseBranch?: string;
  remote?: string;
  docsPath?: string;
  envVars?: Record<string, string>;
  /** Archon-managed env entries that nodes cannot override. */
  protectedEnvKeys?: readonly string[];
  /**
   * The user's credentials each provider's AI-node requests carry, keyed by provider id:
   * env its CLI reads, or request data. Never in `envVars`, so no shell, script or exec
   * node, script tool or other provider gets them.
   */
  providerCredentials?: Readonly<Record<string, UserCredentialDelivery>>;
  /**
   * Which credential each provider spends for each vendor in this execution, as preflight
   * chose it at this start or resume (`assertRunCredentials`). A node records its own in its
   * binding, so a usage limit names the credential that ran out.
   */
  credentialSources?: readonly RunCredentialSource[];
  /** Exact injected credential values, including credentials delivered through files. */
  protectedCredentialValues?: readonly string[];
  aliases?: RawAliasesConfig;
  tiers?: RawTiersConfig;
  commands: { folder?: string };
  workflows?: ResolvedWorkflowPolicy;
  defaults?: {
    loadDefaultWorkflows?: boolean;
    loadDefaultCommands?: boolean;
  };
  // Intersection: generic map for community providers + typed built-in entries.
  // Built-ins are typed so executor/dag-executor get type-safe config access for
  // Claude settingSources, Codex reasoningEffort, etc. without casts.
  // Community providers use the generic [string] index signature.
  assistants: ProviderDefaultsMap & {
    claude: {
      model?: string;
      settingSources?: (typeof SETTING_SOURCES)[number][];
    };
    codex: {
      model?: string;
      modelReasoningEffort?: EffortLevel;
      webSearchMode?: WebSearchMode;
      additionalDirectories?: string[];
    };
  };
}

// ---------------------------------------------------------------------------
// Agent provider factory type
// ---------------------------------------------------------------------------

export type WorkflowEnvironment = Pick<
  WorkflowConfig,
  'envVars' | 'protectedEnvKeys' | 'protectedCredentialValues'
>;

export type AgentProviderFactory = (provider: string) => IAgentProvider;

// ---------------------------------------------------------------------------
// WorkflowDeps — the single injection point
// ---------------------------------------------------------------------------

/**
 * The credential a run spends for one vendor, chosen when it starts or resumes: a stored
 * credential by name (its project's default, else the install's), the provider's native
 * login when the install stores none for the vendor, or a refusal naming what is missing.
 * Stored metadata is safe to inspect before resolving health, which may decrypt or refresh.
 */
export type RunCredentialSelection =
  | {
      state: 'stored';
      name: string;
      scope: 'project' | 'install';
      kind: StoredCredentialKind;
      getStatus: () => Promise<CredentialStatus>;
    }
  | { state: 'native' }
  | { state: 'refused'; message: string };

export type ReleaseVerificationImages = (runId: string, containerEnvId: string) => Promise<void>;

/** What the engine knows about a run at the moment it completes with an outcome. */
export interface RunEndedFacts {
  run: WorkflowRun;
  /** The input names the ended workflow declares: its `inputs:` and its pack's settings. */
  declaredInputs: readonly string[];
  /** The form of the declared outcome, so a binding can be checked against it. */
  outcomeForm: OutcomeForm;
  outcome: RunCompletedOutcome;
  /**
   * The run's result: the value its terminal record holds as `returns` (see
   * `recordedReturn`), undefined when the record has none.
   */
  result: JsonValue | undefined;
  /** The run's own inputs, as `$INPUTS` saw them. */
  inputs: Readonly<Record<string, JsonValue>>;
}

/**
 * A run's completion as its hand-off reads it: the facts of its outcome, or only the run when
 * it completed with none, which starts no run-ended binding but may still meet a trigger
 * file that does not read (`RunEndedStarts.unread`).
 */
export type RunEnd = RunEndedFacts | Pick<RunEndedFacts, 'run'>;

/** What the engine knows about a top-level run on an item at the moment it fails. */
export interface RunFailedFacts {
  run: WorkflowRun;
  /** The input names the failed workflow declares: its `inputs:` and its pack's settings. */
  declaredInputs: readonly string[];
  /** The run's own inputs, as `$INPUTS` saw them. */
  inputs: Readonly<Record<string, JsonValue>>;
  /** Which failure of the run this is, from 1: a run resumed and failed again fails anew. */
  failure: number;
}

/**
 * The starts a completion causes: receipts for the ended run's own item, and linked
 * starts the completing write resolves against the items linked to it. `unread` are the
 * trigger files that do not read and may have been bindings of this end: the completion
 * records them on the run's stop (`handOffIncomplete`), since a start may be missing, until a
 * retry (`archon trigger retry --ref`) hands the end on to them.
 */
export interface RunEndedStarts {
  receipts: readonly SourceReceiptAcceptance[];
  linked: readonly LinkedRunEndedStart[];
  unread: readonly TriggerFileReport[];
}

/** What a run gets from the process's GitHub App. */
export interface GitHubAppInstallations {
  /**
   * Resolve an installation token for (owner, repo), limited to the repositories the
   * install config lets that project reach, refreshed transparently from the cache.
   * Injected as GH_TOKEN/GITHUB_TOKEN so `gh` and `git push` inside worktrees
   * authenticate. Must throw on resolution failure so
   * execution fails before a node can use another credential.
   */
  resolveInstallationToken: (owner: string, repo: string) => Promise<string>;
  /**
   * Install the `gh` shim that fetches a current installation token per call
   * from the server's loopback endpoint; returns the directory to put first
   * on PATH. Throws when installation fails.
   */
  installCliShim: () => string;
  /** Install Archon's git credential helper script; returns its path. Throws on failure. */
  installCredentialHelper: () => string;
}

export interface WorkflowDeps {
  /**
   * Releases a terminal run's recorded verification images; retains live writers and returns
   * non-fatal warnings. Container cleanup requires a supplied effect or a bound resource owner.
   */
  releaseRunResources?: (
    runId: string,
    releaseVerificationImages?: ReleaseVerificationImages
  ) => Promise<void | string[]>;
  providers: ProviderRegistry;
  store: IWorkflowStore;
  /**
   * Optional: the starts a run's completion causes (run-ended bindings), as receipts and
   * linked starts the completing write accepts in its own transaction. Absent, a
   * completion causes none. A binding that cannot start is a refused receipt, and a trigger
   * file that does not read is returned in `unread`; neither fails the run. It throws only
   * for what is no one file's fault, such as a triggers directory that cannot be listed,
   * and the run then fails naming the reason.
   */
  runEndedStarts?: (ended: RunEnd) => Promise<RunEndedStarts>;
  /**
   * Optional: the starts a run's failure causes (run-failed bindings), as receipts the
   * failing write accepts in its own transaction. Absent, a failure causes none. A failure is
   * never held back by its hand-off: when a binding cannot be read, the run fails without
   * starts and the reason is reported.
   */
  runFailedStarts?: (failed: RunFailedFacts) => Promise<readonly SourceReceiptAcceptance[]>;
  /**
   * Optional: the checkout a run that completes leaving asks hands an asks-settled binding
   * with `checkout: "asking-run"`, or leaving waits that a wake binding its pack declares
   * with `checkout: "waiting-run"` follows (`waits`), read before the completing write,
   * which records it on the run for the start that follows, and keeps the run's worktree
   * for it. Undefined when the run leaves only asks and no such binding matches it.
   * A trigger file that does not read is skipped. It throws only for what is no one file's
   * fault, and the run then fails naming the reason, as for `runEndedStarts`.
   */
  asksCheckout?: (run: WorkflowRun, left: { waits: boolean }) => Promise<AsksCheckout | undefined>;
  /**
   * Optional: whether a completing run that may have changed its checkout left its worktree
   * on another branch than its own, read before any of its hand-offs. Undefined when it is on
   * its branch or holds no branch the engine keeps it to (a copy, a pull request's head, in
   * place, no worktree). It throws only when HEAD cannot be read. Separate from
   * `completedRunWorktree` on purpose: an answer here fails the run, a failure there is
   * logged and dropped.
   */
  endedOffBranch?: (run: WorkflowRun) => Promise<OffBranch | undefined>;
  /**
   * Optional: release the worktree a completed run created. `assess` runs before the
   * completion write and its result goes into the terminal record; it returns null when
   * the run has no proof it created its checkout, and reports a failed check as a
   * `check_failed` retention instead of throwing. `release` runs only after the
   * completion write commits and only for a `release` disposition; it re-checks under
   * the worktree lock and throws when it refuses, which the engine logs and ignores.
   */
  completedRunWorktree?: {
    assess(run: WorkflowRun): Promise<WorktreeDisposition | null>;
    release(run: WorkflowRun): Promise<void>;
  };
  getAgentProvider: AgentProviderFactory;
  loadConfig: (cwd: string) => Promise<WorkflowConfig>;
  /** Seal a run-owned config layer before it is persisted in public run metadata. */
  sealRunConfig?: (
    layer: WorkflowRunConfigLayer,
    source: WorkflowRunConfigSource
  ) => WorkflowRunConfigMetadata;
  /** Restore a previously sealed run-owned config layer during continuation. */
  unsealRunConfig?: (metadata: WorkflowRunConfigMetadata) => WorkflowRunConfigLayer;
  /**
   * Read the provider defaults a run recorded, possibly written by a newer binary: drop the
   * keys the provider refuses as unknown, refuse anything else as `run` does, and return the
   * rest as recorded. Absent, the defaults must pass `run` whole, so a run recorded by a
   * newer binary with a provider key this one does not know is refused.
   */
  readRecordedProviderDefaults?: (
    provider: ProviderDescriptor,
    defaults: ProviderDefaults
  ) => ProviderDefaults;
  /**
   * GitHub App mode, looked up when a run needs it: the App can be registered after a host
   * builds its deps, so do not keep the answer beyond the run that asked. Undefined in PAT
   * mode, where the subprocess inherits whatever GITHUB_TOKEN already lives on `process.env`.
   */
  githubApp?: () => GitHubAppInstallations | undefined;
  /**
   * Optional: resolve the originating user's personal GitHub token (decrypted,
   * refreshed on read). Used by the per-user token policy to route a run's
   * `gh`/`git push` through the human who triggered it rather than the shared
   * org/bot token. Returns undefined when the user hasn't connected. Must not
   * throw — return undefined on any failure.
   */
  getUserGithubToken?: (userId: string) => Promise<string | undefined>;
  /** Connected commit author; undefined when this user has no GitHub connection. */
  getUserGithubAuthor?: (userId: string) => Promise<{ name: string; email: string } | undefined>;
  /**
   * Optional: whether per-user GitHub attribution is active for this install
   * (GitHub App configured + TOKEN_ENCRYPTION_KEY set). When false/absent, the
   * token policy is a no-op and subprocesses keep inheriting `process.env`.
   */
  isPerUserGitHubEnabled?: () => boolean;
  /** Where stored credentials live; `files` uses only native provider authentication. */
  credentialStore?: WorkflowStoreKind;
  /**
   * The credential the run's project (`codebaseId`; none: the install) spends for `vendor`.
   * A host without this port holds no stored credentials; preflight leaves its providers to
   * authenticate natively. The run's user never takes part in the choice.
   */
  selectRunCredential?: (
    codebaseId: string | undefined,
    vendor: string
  ) => Promise<RunCredentialSelection>;
  /**
   * Resolve exactly the stored credentials `selected` names into what each of the run's
   * AI-node providers (`destinations`) receives, plus the decrypted values that must be
   * scrubbed from subprocess failures. Called once per execution from `executeWorkflow`,
   * after preflight selected them. Implementations own the delivery map; the engine hands
   * each `providers` entry only to that provider's AI-node requests (`withUserCredentials`),
   * never to the run's shared env. Nothing is written to disk.
   *
   * A named credential that vanished or cannot be used throws
   * `StoredCredentialDeliveryError`, so the run never falls back to another account.
   */
  deliverRunCredentials?: (
    selected: readonly { vendor: string; name: string }[],
    destinations: readonly string[]
  ) => Promise<{
    providers: Record<string, UserCredentialDelivery>;
    protectedValues: string[];
  }>;
  /**
   * The provider's model listing for exactly the stored credentials preflight chose for it
   * (`{ vendor, name }`; empty: the provider's native login and the host env). The host
   * caches it, so a run start does not ask the provider every time, and caps how long a
   * start waits: a listing that does not answer in time is `failed`, so the run starts
   * unchecked and records the miss. Absent: the host cannot list, and preflight does not
   * check efforts against the listed models.
   */
  listRunModels?: (
    provider: string,
    credentials: readonly { vendor: string; name: string }[]
  ) => Promise<ProviderModelCatalog>;
  /**
   * Optional: resolve the originating user's personal AI preferences (model
   * tiers, `@custom` aliases, default assistant) from the DB. Folded into
   * `buildAiProfile` as the highest-precedence layer at the userId-aware
   * seams (executor + chat orchestrator) — the deep execution path only ever
   * sees the resolved profile.
   *
   * Throws when they cannot be read or are not valid. A start that resolves a model
   * through them is then refused, never run on install-wide config.
   */
  getUserAiPrefs?: (userId: string) => Promise<UserAiPrefsLayer>;
}

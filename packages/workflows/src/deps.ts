import type { SETTING_SOURCES } from '@archon/paths/skills';
import type { ResolvedWorkflowPolicy } from './schemas/run-config';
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
import type { ModelReasoningEffort, WebSearchMode } from './schemas';
import { OTHER_ATTENTION_OPTION, type AttentionOption } from './schemas/wait-node';
import {
  describeAttentionRecommendation,
  legacyOccurrenceStep,
  type RunAttention,
  type WorkflowRun,
} from './schemas/workflow-run';
import type { WorktreeDisposition } from './schemas/terminal-record';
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
   * Optional: how an operator types a workflow command on this surface, given the
   * command after the verb prefix (`cancel <id>`). Absent means the chat grammar the
   * core command handler parses, `/workflow <command>`.
   */
  formatWorkflowCommand?(command: string): string;
  /**
   * Optional: how an operator types the chat command `/workflow <command>` on this
   * surface, when that differs from `formatWorkflowCommand`. Absent means the two are the
   * same, as on Slack, whose `/archon-workflow` forwards to chat. The CLI differs: its
   * workflow spelling is a native `archon workflow` route, whose arguments are not always
   * the chat command's.
   */
  formatWorkflowChatCommand?(command: string): string;
  sendStructuredEvent?(conversationId: string, event: PlatformStructuredEvent): Promise<void>;
  emitRetract?(conversationId: string): Promise<void>;
}

/** The part of a surface that decides how an operator types a workflow command there. */
export type WorkflowCommandSurface = Pick<
  IWorkflowPlatform,
  'formatWorkflowCommand' | 'formatWorkflowChatCommand'
>;

/**
 * Spell a workflow command (`cancel <id>`) the way the surface rendering the message
 * accepts it. A surface without its own spelling gets `/workflow <command>`, the chat
 * grammar the core command handler parses; this is the one place that fallback lives.
 */
export function spellWorkflowCommand(surface: WorkflowCommandSurface, command: string): string {
  return surface.formatWorkflowCommand?.(command) ?? `/workflow ${command}`;
}

/**
 * Spell the chat command `/workflow <command>` for the surface rendering the message.
 * Chat help and usage list chat commands, so they use this rather than the workflow
 * spelling, which on the CLI names a native route.
 */
export function spellWorkflowChatCommand(surface: WorkflowCommandSurface, command: string): string {
  return surface.formatWorkflowChatCommand?.(command) ?? spellWorkflowCommand(surface, command);
}

/**
 * How an operator types a workflow command in the CLI. The CLI's platform adapter, its
 * renderers, and every other surface that prints a CLI command (the attention text the
 * server serves) share this one spelling rather than each restating it.
 */
export const CLI_WORKFLOW_SURFACE: Required<WorkflowCommandSurface> = {
  formatWorkflowCommand: command => `archon workflow ${command}`,
  // `archon chat` takes chat commands in the chat grammar.
  formatWorkflowChatCommand: command => spellWorkflowCommand({}, command),
};

/**
 * The notice for a run released because this host could not read its source (#4209).
 * Continuation never selects a released container run, so that one is resumed by hand.
 */
export function sourceReleaseNotice(
  surface: WorkflowCommandSurface,
  runId: string,
  release: { path?: string; nodeId?: string; container: boolean }
): string {
  return (
    `⏸️ Run paused, not failed: this host could not read its frozen source${
      release.path !== undefined ? ` at ${release.path}` : ''
    }${release.nodeId !== undefined ? ` for node '${release.nodeId}'` : ''}. ${
      release.container
        ? 'A container run is not continued automatically; resume it by hand.'
        : 'A host that can read it continues the run on its next continuation scan.'
    }\n` +
    `Resume: \`${spellWorkflowCommand(surface, `resume ${runId}`)}\` | ` +
    `Abandon: \`${spellWorkflowCommand(surface, `abandon ${runId}`)}\``
  );
}

/**
 * How to answer an attention wait, one line per way, spelled for `surface`. The verbs are
 * the `approve`, `reject` and `respond` sugar every surface parses. A `multi_select`
 * answer carries several options at once, which only the CLI's `answer` verb (and its
 * HTTP route) takes, so that line is spelled for the CLI. A recommendation leads, and each
 * option's `does` text precedes the way to choose it. A wait paused before answers existed
 * (a legacy occurrence) takes no answer; it resumes.
 */
export function attentionAnswerLines(
  surface: WorkflowCommandSurface,
  attention: Pick<
    Extract<RunAttention, { kind: 'attention' }>,
    'runId' | 'form' | 'options' | 'other' | 'occurrence' | 'recommendation'
  >
): string[] {
  const { runId, options, recommendation } = attention;
  const command = (text: string): string => `\`${spellWorkflowCommand(surface, text)}\``;
  if (legacyOccurrenceStep(attention.occurrence) !== undefined)
    return [`When it is done, resume: ${command(`resume ${runId}`)}`];
  const choice = (option: AttentionOption): string =>
    option.label === undefined ? option.id : `${option.label} (${option.id})`;
  // What choosing an option does, before the way to choose it.
  const does = (option: AttentionOption): string =>
    option.does === undefined ? '' : `${option.does} `;
  const recommended =
    recommendation === undefined
      ? []
      : [`Recommended: ${describeAttentionRecommendation(recommendation)}`];
  switch (attention.form) {
    case 'message':
      return [`Answer: ${command(`approve ${runId} <your answer>`)}`];
    case 'approval':
      return [
        ...recommended,
        `Approve: ${command(`approve ${runId} [text]`)}`,
        `Reject: ${command(`reject ${runId} [text]`)}`,
      ];
    case 'select':
      return [
        ...recommended,
        ...options.map(
          option =>
            `${choice(option)}: ${does(option)}${command(
              `respond ${runId} ${option.id} ${attention.other === true && option.id === OTHER_ATTENTION_OPTION.id ? '<text>' : '[text]'}`
            )}`
        ),
      ];
    case 'multi_select':
      return [
        ...options
          .filter(option => option.does !== undefined)
          .map(option => `${choice(option)}: ${option.does ?? ''}`),
        `Choose one or more of: ${options.map(choice).join(', ')}`,
        `Answer: \`archon workflow answer ${runId} --occurrence ${attention.occurrence} --choose <id> [--choose <id>]… [--text <text>]\``,
      ];
  }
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
      modelReasoningEffort?: ModelReasoningEffort;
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

/** Stored metadata is safe to inspect before resolving health, which may decrypt or refresh. */
export interface StoredProviderCredential {
  kind: StoredCredentialKind;
  getStatus: () => Promise<CredentialStatus>;
}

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
 * records them on the run's stop (`handOffIncomplete`), since a start may be missing.
 */
export interface RunEndedStarts {
  receipts: readonly SourceReceiptAcceptance[];
  linked: readonly LinkedRunEndedStart[];
  unread: readonly TriggerFileReport[];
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
   * Optional: GitHub App mode. Absent in PAT mode / when not configured: the
   * subprocess inherits whatever GITHUB_TOKEN already lives on `process.env`
   * (the legacy behaviour), so solo installs see zero functional change.
   */
  githubApp?: {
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
    /**
     * Whether the install config lists repositories for the folder project `_folder/<slug>`.
     * A folder project without an entry gets no GitHub credential.
     */
    folderHasTokenReach: (slug: string) => Promise<boolean>;
    /** Install Archon's git credential helper script; returns its path. Throws on failure. */
    installCredentialHelper: () => string;
  };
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
  /** Where stored per-user credentials live; `files` uses only native provider authentication. */
  credentialStore?: WorkflowStoreKind;
  /**
   * The user's stored credential for `vendor`, or `undefined` when none is stored.
   * A host without this port holds no stored credentials; preflight leaves its
   * providers to authenticate natively.
   */
  getUserProviderCredential?: (
    userId: string,
    vendor: string
  ) => Promise<StoredProviderCredential | undefined>;
  /**
   * Optional: resolve the required connected provider credentials into what each of
   * the run's AI-node providers (`destinations`) receives, plus the decrypted values
   * that must be scrubbed from subprocess failures. Called once per run from
   * `executeWorkflow`. Implementations own the delivery map; the engine hands each
   * `providers` entry only to that provider's AI-node requests (`withUserCredentials`),
   * never to the run's shared env. Nothing is written to disk.
   *
   * Vendors selected as connected during preflight must remain connected at
   * delivery. Failures must throw to prevent fallback to another account.
   */
  getUserProviderCredentials?: (
    userId: string,
    destinations: readonly string[],
    vendors: readonly string[],
    connectedVendors: readonly string[]
  ) => Promise<{
    providers: Record<string, UserCredentialDelivery>;
    protectedValues: string[];
  }>;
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

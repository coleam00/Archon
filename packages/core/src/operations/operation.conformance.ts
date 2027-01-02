/**
 * One conformance suite for every surface of the operator operations. Each surface (core
 * called directly, the CLI, HTTP, the chat tools, MCP) carries the same fixtures through its
 * own transport and must return the same result, or the same refusal, for the same input. Each
 * operation family registers its fixtures in `FIXTURES`.
 *
 * The suite writes its fixtures to the SQL store of `ARCHON_HOME`, which it points at a
 * scratch home before anything opens the database; a test file that runs it must be
 * `// @archon-test-isolated`, so the process has no other database open.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { IWorkflowHostStore } from '../workflows/host-store';
import type { RunActor } from './run-authorization';
import { attentionConformance } from './attention-operations.conformance';
import { attentionFeedConformance } from './attention-feed.conformance';
import { attentionClaimConformance } from './attention-claim-operations.conformance';
import { eventWaitConformance } from './event-wait-operations.conformance';
import { startConformance } from './start-operations.conformance';
import { capacityConformance } from './capacity-operations.conformance';
import { eventConformance } from './event-operations.conformance';
import { trackerConformance } from './tracker-operations.conformance';
import { isolationConformance } from './isolation-operations.conformance';
import { databaseConformance } from './database-operations.conformance';
import { installHealthConformance } from './install-health-operation.conformance';
import { homeBackupConformance } from './home-backup.conformance';
import { itemConfigConformance } from './item-config-operations.conformance';
import { itemConformance } from './item-operations.conformance';
import { conformanceSubject, itemOrderConformance } from './item-order.conformance';
import { itemRecordConformance } from './item-record-operations.conformance';
import { conformancePullRequest, holdConformance } from './hold-operations.conformance';
import { credentialConformance } from './credential-operations.conformance';
import { itemEndConformance } from './item-end-operations.conformance';
import { itemGetConformance } from './item-get-operation.conformance';
import { itemListConformance } from './item-list-operations.conformance';
import { rulingConformance } from './ruling-operations.conformance';
import { landingConformance } from './landing-operations.conformance';
import { linkConformance } from './link-operations.conformance';
import {
  depsOf,
  invokeOperation,
  type OperationTable,
  type Refusal,
  type TableDeps,
} from './operation';
import { projectConformance } from './project-operations.conformance';
import { projectEnvConformance } from './project-env-operations.conformance';
import { operatorTokenConformance } from './operator-token-operations.conformance';
import { oauthGrantConformance } from './oauth-grant-operations.conformance';
import { permissionConformance } from './operator-permissions.conformance';
import type { OperatorDeps, OperatorOperationName } from './operator-operations';
import { runOperationsConformance } from './run-operations.conformance';
import { runResumeConformance } from './run-resume.conformance';
import { runRestartConformance } from './run-restart.conformance';
import { runStartConformance } from './run-start.conformance';
import { runGetConformance } from './run-get.conformance';
import { runListConformance } from './run-list.conformance';
import { runListEndedConformance } from './run-list-ended.conformance';
import { runListLimitWaitsConformance } from './run-list-limit-waits.conformance';
import { runCleanupConformance } from './run-cleanup.conformance';
import { runEndTurnConformance } from './end-turn.conformance';
import { runSteerConformance } from './run-steer.conformance';
import { runEndProcessesConformance } from './run-end-processes.conformance';
import { nodeSessionConformance } from './node-session-operations.conformance';
import { whoamiConformance } from './whoami-operation.conformance';
import { workflowValidateConformance } from './workflow-validate-operation.conformance';

/** What a surface answered: the operation's result, or its refusal. */
export type SurfaceOutcome = { ok: true; result: unknown } | { ok: false; refusal: Refusal };

/**
 * A surface under test: it carries `input` to operation `name` through its own transport,
 * as the operator. A surface that can also carry a signed-in user (`callAs`, named by the
 * user's `web` platform identity) runs the fixtures that judge who asks; the CLI cannot, as
 * it always acts as the operator. A surface whose operator can declare a name (`callNamed`:
 * the CLI's `--as`, an operator token over HTTP or MCP) runs the fixtures that need one.
 */
export interface OperationSurface<Name extends string> {
  call(name: Name, input: Record<string, unknown>): Promise<SurfaceOutcome>;
  callAs?(webIdentity: string, name: Name, input: Record<string, unknown>): Promise<SurfaceOutcome>;
  callNamed?(declared: string, name: Name, input: Record<string, unknown>): Promise<SurfaceOutcome>;
}

/** The install a surface acts on: the deps of the operations, and the stores behind them. */
export interface ConformanceInstall {
  /** `ARCHON_HOME`: a surface that builds its own deps, as the CLI does, opens the install here. */
  home: string;
  deps: OperatorDeps;
  store: IWorkflowStore;
  users: IWorkflowHostStore['users'];
}

/**
 * The open install a fixture suite acts on, readable once the suite's tests run: its home,
 * the store and deps behind the operations, a registered codebase, and the surface's `call`,
 * whose outcome comes back through JSON as the wire would carry it.
 */
export interface ConformanceHost extends ConformanceInstall {
  /** The one host the install's drain of queued starts drains (`deps.drainQueuedStarts`). */
  hostId: string;
  codebaseId: string;
  call: OperationSurface<OperatorOperationName>['call'];
  /**
   * Whether the surface can sign a user in, known when the tests are registered, so a
   * fixture that judges who asks registers only where it can run.
   */
  signsIn: boolean;
  /** The surface's `callAs`; it throws on a surface that cannot sign a user in. */
  callAs: NonNullable<OperationSurface<OperatorOperationName>['callAs']>;
  /** Whether the operator can declare a name on the surface, known as `signsIn` is. */
  namesOperator: boolean;
  /** The surface's `callNamed`; it throws on a surface whose operator cannot name itself. */
  callNamed: NonNullable<OperationSurface<OperatorOperationName>['callNamed']>;
  /**
   * Whether what the surface answers goes into a model's transcript, as a chat's tool results
   * do, so it offers no operation that answers with a secret or takes one (`modelMayCall`).
   */
  transcribed: boolean;
}

const CONFORMANCE_HOST_ID = 'conformance-host';
/** The `cli` identity an operator's start runs as on the conformance install (`runAs`). */
export const CONFORMANCE_OPERATOR = 'conformance-operator';

/** Every operation family's fixtures. */
const FIXTURES: readonly ((host: ConformanceHost) => void)[] = [
  attentionConformance,
  attentionFeedConformance,
  attentionClaimConformance,
  eventWaitConformance,
  projectConformance,
  projectEnvConformance,
  workflowValidateConformance,
  startConformance,
  runOperationsConformance,
  runResumeConformance,
  runRestartConformance,
  runStartConformance,
  runGetConformance,
  runListConformance,
  runListEndedConformance,
  runListLimitWaitsConformance,
  runCleanupConformance,
  runEndTurnConformance,
  runSteerConformance,
  runEndProcessesConformance,
  nodeSessionConformance,
  capacityConformance,
  eventConformance,
  trackerConformance,
  isolationConformance,
  itemConfigConformance,
  itemConformance,
  itemOrderConformance,
  itemRecordConformance,
  itemEndConformance,
  itemGetConformance,
  itemListConformance,
  rulingConformance,
  landingConformance,
  linkConformance,
  homeBackupConformance,
  databaseConformance,
  installHealthConformance,
  holdConformance,
  credentialConformance,
  operatorTokenConformance,
  oauthGrantConformance,
  whoamiConformance,
  permissionConformance,
];

/** The operations of `table` called directly: the surface every other one translates. */
export function coreSurface<T extends OperationTable>(
  table: T,
  deps: TableDeps<T>,
  users: Pick<IWorkflowHostStore['users'], 'findUserByPlatformIdentity'>
): OperationSurface<keyof T & string> {
  const invoke = (name: keyof T & string, input: Record<string, unknown>, actor: RunActor) =>
    invokeOperation(table[name], depsOf(table, deps, name), input, actor, 'conformance');
  return {
    call: (name, input) => invoke(name, input, { kind: 'operator' }),
    callAs: async (webIdentity, name, input) => {
      const user = await users.findUserByPlatformIdentity('web', webIdentity);
      if (user === null) throw new Error(`No user has the web identity ${webIdentity}.`);
      return invoke(name, input, { kind: 'user', userId: user.id });
    },
    callNamed: (declared, name, input) => invoke(name, input, { kind: 'operator', declared }),
  };
}

/**
 * Run every fixture suite against the surface `connect` builds over one scratch install.
 * `surface` names it in the test titles. `ownFixtures` are cases only this surface's transport
 * can carry, such as a caller named on an HTTP request; they run over the same install.
 * `signsIn` says whether the surface has `callAs`, and `namesOperator` whether it has
 * `callNamed`; the install refuses to open when either disagrees. `transcribed` says whether
 * its answers go into a model's transcript.
 */
export function runOperatorConformance(
  surface: string,
  connect: (
    install: ConformanceInstall
  ) => OperationSurface<OperatorOperationName> | Promise<OperationSurface<OperatorOperationName>>,
  ownFixtures: readonly ((host: ConformanceHost) => void)[] = [],
  {
    signsIn = false,
    namesOperator = false,
    transcribed = false,
  }: { signsIn?: boolean; namesOperator?: boolean; transcribed?: boolean } = {}
): void {
  describe(`operator operations through ${surface}`, () => {
    let open: ConformanceHost | undefined;
    const live = (): ConformanceHost => {
      if (open === undefined) throw new Error('The conformance install is not open yet.');
      return open;
    };
    const host: ConformanceHost = {
      get home() {
        return live().home;
      },
      get codebaseId() {
        return live().codebaseId;
      },
      hostId: CONFORMANCE_HOST_ID,
      get deps() {
        return live().deps;
      },
      get store() {
        return live().store;
      },
      get users() {
        return live().users;
      },
      signsIn,
      callAs: (webIdentity, name, input) => live().callAs(webIdentity, name, input),
      namesOperator,
      callNamed: (declared, name, input) => live().callNamed(declared, name, input),
      transcribed,
      call: (name, input) => live().call(name, input),
    };

    let priorUserId: string | undefined;
    beforeAll(async () => {
      // The unnamed operator is the install operator (`installOperatorName`); fixing it to the
      // user `runAs` starts as keeps who starts and who answers the same on every machine. Set
      // before any surface connects: a surface may name its operator once, on first call.
      priorUserId = process.env.ARCHON_USER_ID;
      process.env.ARCHON_USER_ID = CONFORMANCE_OPERATOR;
      // Resolved, as a start resolves its checkout, so a start in it is in the conformance project.
      const home = await realpath(await mkdtemp(join(tmpdir(), 'archon-operator-conformance-')));
      process.env.ARCHON_HOME = home;
      process.env.DATABASE_URL = '';
      // A trigger file naming the conformance host, so a surface that drains the hosts its
      // install's trigger files name (the CLI) drains the host the fixtures queue starts on.
      await mkdir(join(home, 'triggers'), { recursive: true });
      await writeFile(
        join(home, 'triggers', 'conformance.json'),
        JSON.stringify({
          version: 1,
          sourceInstanceId: 'conformance',
          binding: {
            bindingId: 'conformance',
            bindingRevision: null,
            hostId: CONFORMANCE_HOST_ID,
            runAsUserId: 'operator',
            resource: 'conformance',
            overlap: 'queue',
            launch: {
              cwd: home,
              workflowName: 'build',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        })
      );
      // Loading config, which a restart's preparation does, needs the platforms registered.
      const { setPlatformPolicies } = await import('../platforms/registry');
      setPlatformPolicies([{ id: 'conformance', workspaceRetention: 'retain' }]);
      // A backup copies the App key file the env names; the scratch install names none.
      process.env.GITHUB_APP_PRIVATE_KEY_PATH = '';
      // Loaded only now, so the database they open is the scratch home's.
      const { operatorAttentionQueue } = await import('./attention-queue');
      const { createSqlWorkflowOperations, createWorkflowHostStore } = await import(
        '../workflows/sql-host'
      );
      const { createWorkflowDeps, createWorkflowStore } = await import(
        '../workflows/store-adapter'
      );
      const { startRetryDeps } = await import('./start-retry');
      const { handOffRetryDeps } = await import('./hand-off-retry');
      const { createCodebase, moveCodebase, renameCodebase } = await import('../db/codebases');
      const { deleteProject } = await import('./project-delete');
      const namedCredentials = await import('../db/named-credentials');
      const envVars = await import('../db/env-vars');
      const { createSqlWorkflowHost } = await import('../workflows/sql-host');
      const { drainResourceStartHost, startReceiptBindings } = await import(
        '../workflows/resource-start-host'
      );
      const { runRestartDeps } = await import('./run-restart-operation');
      const { runReader } = await import('../workflows/run-read');
      const { runStartDeps } = await import('./run-start-operation');
      const operatorTokens = await import('../db/operator-tokens');
      const oauthGrants = await import('../db/oauth-grants');
      const store = createWorkflowStore();
      const records = createWorkflowHostStore();
      const workflowHost = createSqlWorkflowHost();
      const codebaseId = (await createCodebase({ name: 'conformance', default_cwd: home })).id;
      // One second apart, so two backups into one directory never share a name.
      let tick = 0;
      // A wake pass of this host continues an answered pause; the queue names wakers as it does.
      const hostWaking = 'wakes';
      const deps: OperatorDeps = {
        queue: operatorAttentionQueue(store, records.isolation, hostWaking),
        operations: createSqlWorkflowOperations(store, records),
        turnGithub: createWorkflowDeps(),
        userOf: records.users.getUserById,
        projects: {
          codebases: records.codebases,
          renameProject: renameCodebase,
          isolation: records.isolation,
          moveProject: moveCodebase,
          deleteProject,
        },
        projectEnv: { store: envVars, codebases: records.codebases },
        // No surface starts what a retry writes here; its host's drain would.
        ...startRetryDeps({ deps: { ...createWorkflowDeps(), store }, records }, {}),
        ...handOffRetryDeps({ deps: { ...createWorkflowDeps(), store }, records }),
        runTargets: { store, codebases: records.codebases },
        workflowCheck: {
          codebases: records.codebases,
          users: records.users,
          getUserAiPrefs: createWorkflowDeps().getUserAiPrefs,
          discoverForgePlugins: async () => {
            throw new Error('No fixture checks a pack that needs a forge operation.');
          },
        },
        endTurns: { store },
        steering: { store },
        // Conversations are private here, so a surface that signs a user in shows who may
        // reach which; the operator reaches every one whatever this says.
        nodeSessions: {
          store,
          getConversation: id => records.conversations.getConversationById(id),
          distinctUsers: () => true,
        },
        // A restart's start is prepared and admitted on the conformance host before the
        // operation reads it back, as the CLI does; an admitted run is left pending, as nothing
        // executes it. A refused preparation is on its receipt, which the operation reports.
        ...runRestartDeps(
          { deps: { ...createWorkflowDeps(), store }, records },
          {
            hostId: async () => CONFORMANCE_HOST_ID,
            started: async written =>
              startReceiptBindings(
                { ...workflowHost, hostId: CONFORMANCE_HOST_ID, startAdmitted: async () => null },
                new Set(written.map(({ receipt }) => receipt.id))
                // Thrown as well as recorded; the operation reports it from the receipt.
              ).catch(() => undefined),
          }
        ),
        // A start is prepared and admitted on the conformance host, as a restart is; an
        // operator's start runs as the user the conformance host names.
        ...runStartDeps(
          { deps: { ...createWorkflowDeps(), store }, records },
          {
            hostId: async () => CONFORMANCE_HOST_ID,
            started: async written =>
              startReceiptBindings(
                { ...workflowHost, hostId: CONFORMANCE_HOST_ID, startAdmitted: async () => null },
                new Set(written.map(({ receipt }) => receipt.id))
              ).catch(() => undefined),
            runAs: async () => {
              const user = await records.users.findOrCreateUserByPlatformIdentity(
                'cli',
                CONFORMANCE_OPERATOR
              );
              if (user === null) throw new Error('The conformance operator was not created.');
              return user.id;
            },
            distinctUsers: () => true,
          }
        ),
        // An order is prepared and admitted on the conformance host, as a start is. No fixture
        // depends on a forge plugin: the host reads its own URLs.
        itemOrder: {
          host: { deps: { ...createWorkflowDeps(), store }, records },
          resolveSubject: async url => conformanceSubject(url),
          started: async written =>
            startReceiptBindings(
              { ...workflowHost, hostId: CONFORMANCE_HOST_ID, startAdmitted: async () => null },
              new Set(written.map(({ receipt }) => receipt.id))
            ).catch(() => undefined),
        },
        // The store's real claim of the run, so a lost claim is a real conflict; nothing
        // executes the run afterwards. A running run resumes only under a live-owner lease,
        // which nothing here opens, so the fixtures resume failed and paused runs.
        // No workflow backs the run, so the claim records what was asked with no step planned for it.
        continueRun: async (run, _actor, rerun) => {
          const plan = rerun && { request: rerun, steps: [] };
          await store.resumeWorkflowRun(run.id, undefined, undefined, plan);
          return { ok: true };
        },
        hostWaking,
        drainsHost: hostId => hostId === CONFORMANCE_HOST_ID,
        // A real drain of one host; an admitted start is left pending, as nothing executes it.
        drainQueuedStarts: async () => {
          await drainResourceStartHost({
            ...workflowHost,
            hostId: CONFORMANCE_HOST_ID,
            startAdmitted: async () => null,
          });
          return {
            hostIds: [CONFORMANCE_HOST_ID],
            refusedStarts: [],
            retryingStarts: [],
            failures: [],
          };
        },
        capacity: { store },
        events: { bundled: {}, codebases: records.codebases, store, users: records.users },
        runReads: runReader({ store, ...records }),
        runLists: { store },
        runCleanup: { store },
        startRepairs: { store },
        itemConfig: { store },
        items: { store },
        itemEnds: { store },
        rulings: { store },
        itemRecords: { store },
        landings: { store },
        links: { store },
        // No fixture depends on a forge: its pull requests stand as their URL says.
        holds: {
          store,
          codebases: records.codebases,
          readPullRequest: async url => conformancePullRequest(url),
        },
        credentials: { store: namedCredentials, codebases: records.codebases },
        install: {
          engineVersion: 'conformance',
          storeKind: async () => 'sqlite',
          now: () => new Date(Date.UTC(2026, 0, 1) + 1000 * tick++),
          freeBytes: async () => Number.MAX_SAFE_INTEGER,
        },
        installHealth: {
          readHolds: () => store.listHolds(),
          openRecords: async () => ({
            codebases: records.codebases,
            users: records.users,
            getUserAiPrefs: createWorkflowDeps().getUserAiPrefs,
          }),
          forgeCredentialEnv: () => Promise.reject(new Error('No fixture project has a remote.')),
        },
        operatorTokens,
        oauthGrants,
      };
      const connected = await connect({ home, deps, store, users: records.users });
      // Through JSON, so every surface is compared as it would be read on the wire.
      const wire = async (outcome: Promise<SurfaceOutcome>) =>
        JSON.parse(JSON.stringify(await outcome)) as SurfaceOutcome;
      const { callAs, callNamed } = connected;
      if ((callAs !== undefined) !== signsIn)
        throw new Error(`${surface} ${signsIn ? 'has no' : 'has a'} callAs, against its signsIn.`);
      if ((callNamed !== undefined) !== namesOperator)
        throw new Error(
          `${surface} ${namesOperator ? 'has no' : 'has a'} callNamed, against its namesOperator.`
        );
      open = {
        home,
        codebaseId,
        hostId: CONFORMANCE_HOST_ID,
        deps,
        store,
        users: records.users,
        call: (name, input) => wire(connected.call(name, input)),
        signsIn,
        callAs: (webIdentity, name, input) => {
          if (callAs === undefined) throw new Error(`${surface} cannot sign a user in.`);
          return wire(callAs.call(connected, webIdentity, name, input));
        },
        namesOperator,
        callNamed: (declared, name, input) => {
          if (callNamed === undefined) throw new Error(`${surface}'s operator cannot name itself.`);
          return wire(callNamed.call(connected, declared, name, input));
        },
        transcribed,
      };
    });

    afterAll(async () => {
      const { closeDatabase } = await import('../db/connection');
      await closeDatabase();
      if (open !== undefined) await removeTempTree(open.home);
      if (priorUserId === undefined) delete process.env.ARCHON_USER_ID;
      else process.env.ARCHON_USER_ID = priorUserId;
    });

    for (const fixtures of [...FIXTURES, ...ownFixtures]) fixtures(host);
  });
}

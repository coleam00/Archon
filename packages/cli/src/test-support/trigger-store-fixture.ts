/**
 * Fixtures shared by the trigger store specs (`trigger-store`, `trigger-execution` and
 * `trigger-base-branch` `.integration.spec.ts`): a scratch host, a registered project with a
 * timer binding, receipt builders and readers for what the commands print.
 */
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { registerFolder } from '@archon/core/handlers/clone';
import { createFileWorkflowHost } from '@archon/core/workflows/file-host';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type {
  ResourceStartBindingIntent,
  SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import { captureStreams } from './command';
import { createScratchWorkflowHost } from './workflow-store';

/**
 * Project config that keeps the bundled workflows and commands out of discovery. Without it,
 * every fire, preparation and execute re-parses all bundled workflows, which was most of each
 * command's time in these specs; no trigger test reads a bundled workflow.
 */
export const NO_BUNDLED_DEFAULTS =
  'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n';

/** Writes `project`'s `portable` workflow, with the config that keeps bundled defaults out. */
export async function writeTriggerProject(project: string, workflowYaml: string): Promise<void> {
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  await writeFile(join(project, '.archon/workflows/portable.yaml'), workflowYaml);
  await writeFile(join(project, '.archon/config.yaml'), NO_BUNDLED_DEFAULTS);
}

export const undeclaredWorkflow =
  'name: portable\ndescription: No inputs\nnodes:\n  - id: result\n    bash: echo done\n';

export function acceptance(
  binding: ResourceStartBindingIntent,
  deliveryId: string
): SourceReceiptAcceptance {
  return {
    receipt: {
      id: randomUUID(),
      sourceInstanceId: 'portable',
      deliveryId,
      contentDigest: deliveryId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'matched',
    bindings: [binding],
  };
}

export const noDispatch = async (): Promise<null> => null;
/** An environment with no calling node, whatever the shell running the tests exports. */
export const NO_RUN: NodeJS.ProcessEnv = {};

export type PrintedReceipt = {
  id: string;
  bindings: {
    status: string;
    ownerId: string | null;
    requestStatus: string | null;
    disposition: { status: string; requestId: string } | null;
    /** `trigger inspect` rejoins the fire's choices onto the intent it reads back. */
    intent?: { startOverrides?: unknown } | null;
  }[];
};

/**
 * The last JSON document printed on `stdout`: the logger shares the stream, so a command's
 * pretty-printed object is found by its unindented opening line.
 */
export function lastDocument(stdout: string) {
  return JSON.parse(stdout.slice(stdout.lastIndexOf('\n{\n') + 1));
}

/** The JSON object `command` prints on stdout. */
export async function printedJson(command: () => Promise<unknown>) {
  return lastDocument((await captureStreams(command)).stdout);
}

/**
 * The fixtures that make scratch directories. `track` is the calling spec's
 * `trackTempRoots()`, which removes them after each test.
 */
export function triggerStoreFixtures(track: (root: string) => string) {
  /** A host over `store`, or over a scratch file store whose directory goes to `onRoot`. */
  function hostForTest(
    options: { store?: WorkflowHost['deps']['store']; onRoot?: (root: string) => void } = {}
  ): Promise<WorkflowHost> {
    return createScratchWorkflowHost(root => {
      options.onRoot?.(root);
      return track(root);
    }, options.store);
  }

  /** A registered project, a user, and a timer config that fires `portable` on host `host`. */
  async function fireFixture(fileStore = false): Promise<{
    stateRoot: string;
    host: WorkflowHost;
    project: string;
    userId: string;
    configPath: string;
    inputsPath: string;
    restore: () => void;
  }> {
    const root = track(await mkdtemp(join(tmpdir(), 'archon-trigger-store-')));
    const project = join(await realpath(root), 'project');
    await writeTriggerProject(project, undeclaredWorkflow);
    const previousHome = process.env.ARCHON_HOME;
    process.env.ARCHON_HOME = join(root, 'home');
    registerBuiltinProviders();
    setPlatformPolicies([]);
    const stateRoot = join(root, 'state');
    const host = fileStore ? await createFileWorkflowHost(stateRoot) : await hostForTest();
    await registerFolder(host.records.codebases, project, 'portable');
    const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
    if (!user) throw new Error('Expected test identity');
    const configPath = join(root, 'timer.json');
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        sourceInstanceId: 'timer',
        binding: {
          bindingId: 'fired',
          bindingRevision: null,
          hostId: 'host',
          runAsUserId: user.id,
          resource: 'portable',
          capacity: 1,
          overlap: 'queue',
          launch: {
            cwd: project,
            workflowName: 'portable',
            inputs: {},
            isolation: { kind: 'in-place' },
          },
        },
        schedule: { intervalSeconds: 60, runAtLoad: false },
      })
    );
    return {
      stateRoot,
      host,
      project,
      userId: user.id,
      configPath,
      inputsPath: join(root, 'inputs.json'),
      restore: () => {
        if (previousHome === undefined) delete process.env.ARCHON_HOME;
        else process.env.ARCHON_HOME = previousHome;
      },
    };
  }

  return { hostForTest, fireFixture };
}

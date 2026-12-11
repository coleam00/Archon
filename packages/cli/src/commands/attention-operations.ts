/**
 * The attention operations as CLI commands: `workflow attention --ref`, `workflow answer
 * --ref` and `workflow withdraw --ref`. Each parses its flags, or the operation's JSON input
 * from `--data-file <path|->`, into the operation's input schema, calls the operation every
 * surface calls, and prints its result or its typed refusal. This module owns only the
 * transport: flags, text, and the exit code of each refusal.
 */
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import {
  attentionOperations,
  parseAttentionInput,
  type AttentionOperation,
  type AttentionOperationName,
  type AttentionRefusal,
  type AttentionRefusalCode,
  type AttentionStart,
} from '@archon/core/operations/attention-operations';
import { NOTHING_STARTED, type AttentionItemDeps } from '@archon/core/operations/attention-items';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import type { AttentionQueueItem } from '@archon/workflows/attention-queue';
import { existsSync } from 'node:fs';
import { readAsksCheckout } from '@archon/workflows/schemas/resource-start';
import type { IWorkflowStore } from '@archon/workflows/store';
import { cliActor } from '../utils/calling-node';
import { servedHosts } from '../utils/install-hosts';
import { readDataFile } from '../utils/data-file';
import { writeJsonLine } from '../utils/stdout';
import { retryCommand } from '@archon/workflows/attention-text';
import { attentionItemLines } from './workflow-attention-text';
import { admittedByText } from './workflow-item-text';
import { ATTENTION_COMMAND_ROUTES } from '../routes/attention-operations';

/**
 * The exit code of every refusal, apart from success (0) and a usage or other failure (1).
 * The JSON `refusal.code` says which refusal; scripts branch on it, never on the message.
 */
export const ATTENTION_REFUSAL_EXIT = 2;

/** The parsed flags of one invocation, as the CLI's `parseArgs` gives them. */
export type AttentionCommandFlags = Record<string, unknown>;

/** How one operation's result reads as CLI text; its flags are its `ATTENTION_COMMAND_ROUTES` entry. */
interface AttentionCommand<Result> {
  /** What the command prints without `--json`. */
  text(result: Result, store: AnswerStore): Promise<string>;
}

type CommandOf<Op> =
  Op extends AttentionOperation<string, infer _Input, infer Result, infer _Code>
    ? AttentionCommand<Result>
    : never;

const string = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** `settled` and `nothingStarted` in words, then what the settlement started. */
export function settlementText(
  result: { settled?: boolean; nothingStarted?: true },
  starts: string
): string {
  if (result.settled !== true) return starts;
  return ` That was the last open ask of its set; the set is settled.${result.nothingStarted === true ? ` ${NOTHING_STARTED}` : ''}${starts}`;
}

/**
 * What each attention operation prints. Typed over the
 * whole table, so an operation with no entry fails the type-check here; how the CLI reaches
 * each one is `ATTENTION_COMMAND_ROUTES`.
 */
export const ATTENTION_OPERATION_COMMANDS: {
  [Name in AttentionOperationName]: CommandOf<(typeof attentionOperations)[Name]>;
} = {
  get: {
    text: async result => attentionItemLines(result.item, 'full').join('\n'),
  },
  answer: {
    text: async (result, store) => {
      if (result.answered === 'ask')
        return result.unchanged
          ? `${result.ref} already has this answer; nothing changed.`
          : `Answered ${result.ref}.${settlementText(result, await startsText(result, store, servedHosts))}`;
      const after = result.cancelled
        ? ' The gate has no rework path, so the run is cancelled.'
        : result.resumeCommand !== undefined
          ? ` Continue it with ${result.resumeCommand}.`
          : ' The run continues on its own while an Archon server is running.';
      const warnings = (result.cleanupWarnings ?? []).map(warning => `\nWarning: ${warning}`);
      return `Answered ${result.ref} (run ${result.runId}).${after}${warnings.join('')}`;
    },
  },
  withdraw: {
    text: async (result, store) =>
      result.unchanged
        ? `${result.ref} was already withdrawn; nothing changed.`
        : `Withdrew ${result.ref}.${settlementText(result, await startsText(result, store, servedHosts))}`,
  },
};

/**
 * The operation's input: its input flags, each filling the key it is named for, or
 * `--data-file`, never both. Undefined when neither is given. The operation's input schema
 * validates it, not this.
 */
async function readInput(input: readonly string[], flags: AttentionCommandFlags): Promise<unknown> {
  const given = input.filter(key => flags[key] !== undefined);
  const fromFlags =
    given.length === 0 ? undefined : Object.fromEntries(given.map(key => [key, flags[key]]));
  const dataFile = string(flags['data-file']);
  if (dataFile === undefined) return fromFlags;
  if (fromFlags !== undefined)
    throw new UsageError('Pass the input as flags or with --data-file, not both.');
  const source = await readDataFile(dataFile);
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    throw new UsageError(`--data-file is not JSON: ${(error as Error).message}`);
  }
}

class UsageError extends Error {}

/** What `AnswerStore` reads to say how to start a stage by hand. */
type AnswerStore = Pick<IWorkflowStore, 'getWorkflowRun'>;

/** A close's result as the start text reads it: the item it acted on and its starts. */
interface ClosedResult {
  item: AttentionQueueItem;
  starts: readonly AttentionStart[];
}

/**
 * What a settling close says about the starts it wrote, from where each stood when the
 * operation returned: prepared, waiting for its host's drain (and whether this install
 * drains that host), or not started, with its receipt, the retry that starts it once its cause
 * is fixed, and how to start the stage by hand when the fix is to the trigger file.
 */
export async function startsText(
  result: ClosedResult,
  store: AnswerStore,
  readServed: () => Promise<ReadonlySet<string>>
): Promise<string> {
  if (result.starts.length === 0) return '';
  try {
    return await describeStarts(result, store, readServed);
  } catch (error) {
    // The close has committed: a failure to read what to say about its starts is reported
    // beside the recorded answer, naming the receipts, and never fails the command.
    const receiptIds = result.starts.map(start => start.receiptId);
    return `\n\u26a0\ufe0f The settlement recorded ${String(receiptIds.length)} bound stage start(s), but what to do about them could not be read: ${(error as Error).message}. archon trigger inspect <receipt> shows each: ${receiptIds.join(', ')}.`;
  }
}

async function describeStarts(
  result: ClosedResult,
  store: AnswerStore,
  readServed: () => Promise<ReadonlySet<string>>
): Promise<string> {
  const { starts } = result;
  const itemKey = result.item.item?.key ?? '<key>';
  const bindings = starts.flatMap(start =>
    start.bindings.map(binding => ({ receiptId: start.receiptId, ...binding }))
  );
  const prepared = bindings.filter(binding => binding.status === 'complete');
  const waiting = bindings.filter(
    binding => binding.status === 'pending' || binding.status === 'preparing'
  );
  const notStarted = [
    ...starts.flatMap(start =>
      start.outcome === 'matched'
        ? []
        : [
            {
              receiptId: start.receiptId,
              bindingId: undefined,
              reason: start.reason ?? 'its binding was rejected',
            },
          ]
    ),
    ...bindings.flatMap(binding =>
      binding.status === 'failed' || binding.status === 'rejected' || binding.status === 'unmatched'
        ? [
            {
              receiptId: binding.receiptId,
              bindingId: binding.bindingId,
              reason: binding.error ?? `its preparation is ${binding.status}`,
            },
          ]
        : []
    ),
  ];
  const unread = starts.filter(start => start.unread !== undefined);
  const served = waiting.length > 0 ? await readServed() : new Set<string>();
  const recovery = notStarted.length > 0 ? await checkoutRecovery(result.item, store, itemKey) : '';
  return [
    ...(prepared.length > 0
      ? [
          ` It prepared ${String(prepared.length)} bound stage start(s) on the item; archon workflow runs --item ${itemKey} shows them.`,
        ]
      : []),
    ...waiting.map(({ receiptId, hostId }) =>
      hostId === null
        ? `\nA bound stage waits, but its binding names no host; receipt ${receiptId} records it (archon trigger inspect ${receiptId}).`
        : `\nA bound stage waits on host '${hostId}': ${admittedByText(hostId, served)}. Receipt ${receiptId} records it.`
    ),
    ...notStarted.map(
      ({ receiptId, bindingId, reason }) =>
        `\n\u26a0\ufe0f The next stage was not started: ${reason}. Receipt ${receiptId} records it (archon trigger inspect ${receiptId}). Once what it names is fixed outside the trigger file, start it as its binding would: ${retryCommand(receiptId, bindingId)}. A retry starts only the binding as it was refused, so after a fix to the trigger file start the stage by hand with the inputs the binding should have passed: the answers as archon workflow runs --item ${itemKey} --json lists them, and the asking run's inputs and result. For a binding without checkout, put them in a file and run archon trigger fire --binding <trigger file> --item ${itemKey} --inputs <file>. For one that takes the asking run's checkout (on.asksSettled.checkout), which a fire refuses: ${recovery}`
    ),
    ...unread.map(
      ({ receiptId, unread: error }) =>
        `\n\u26a0\ufe0f The settlement recorded a bound stage start, but where it stands could not be read: ${error ?? ''}. archon trigger inspect ${receiptId} shows it.`
    ),
  ].join('');
}

/**
 * How to start a stage that takes the asking run's checkout by hand, from what that run
 * recorded: adopt the run whose worktree holds the checkout (the asking run, or for a
 * read-only asking stage the run whose checkout it was given, never its deleted copy), or
 * run the asking workflow again when no checkout is left to hand over.
 */
async function checkoutRecovery(
  item: AttentionQueueItem,
  store: AnswerStore,
  itemKey: string
): Promise<string> {
  const askingId = item.kind === 'attention' ? item.askedIn?.runId : undefined;
  const asking = askingId === undefined ? null : await store.getWorkflowRun(askingId);
  const recorded = asking ? readAsksCheckout(asking) : undefined;
  if (recorded === undefined || !('handoff' in recorded) || !existsSync(recorded.worktree))
    return `the checkout it left is gone or was never recorded, so run ${asking ? `'${asking.workflow_name}'` : 'the asking workflow'} again on the item.`;
  const holder = recorded.handoff.runId;
  return `run archon workflow run <stage> --adopt ${holder} --item ${itemKey} with an --input <name>=<value> for each input the binding maps, since --adopt carries the checkout and not the answers. Run ${holder} holds the checkout${holder === asking?.id ? '' : `, which the read-only asking run ${asking?.id ?? ''} was given`}; adoption continues its branch as it is now.`;
}

/** Print a refusal and return its exit code. */
async function printRefusal(refusal: AttentionRefusal, json: boolean | undefined): Promise<number> {
  if (json) await writeJsonLine({ ok: false, refusal });
  else
    console.error(
      // An item that takes no answer says what does move it.
      refusal.code === 'takes_no_answer'
        ? [`Error: ${refusal.message}`, ...attentionItemLines(refusal.item, 'full')].join('\n')
        : `Error: ${refusal.message}`
    );
  return ATTENTION_REFUSAL_EXIT;
}

/** What an attention command reads and writes through: the operations' deps, and the store the starts are read back from. */
export type AttentionCommandDeps = AttentionItemDeps & { store: AnswerStore };

async function execute<Input, Result, Code extends AttentionRefusalCode>(
  deps: AttentionCommandDeps,
  operation: AttentionOperation<string, Input, Result, Code>,
  command: AttentionCommand<Result>,
  route: { input: readonly string[]; usage: string },
  flags: AttentionCommandFlags,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv
): Promise<number> {
  let raw: unknown;
  try {
    raw = await readInput(route.input, flags);
    if (raw === undefined) throw new UsageError(route.usage);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    if (json) await writeJsonLine({ ok: false, error: error.message });
    else console.error(error.message);
    return 1;
  }
  const parsed = parseAttentionInput(operation, raw);
  if (!parsed.ok) return printRefusal(parsed.refusal, json);
  const actor = cliActor(string(flags.as), env);
  const outcome = await operation.run(deps, parsed.input, actor, 'cli');
  if (!outcome.ok) return printRefusal(outcome.refusal, json);
  if (json) await writeJsonLine({ ok: true, ...outcome.result });
  else console.log(await command.text(outcome.result, deps.store));
  return 0;
}

/**
 * Run attention operation `name` from the CLI: 0 when it did what was asked, 2 for a typed
 * refusal, 1 for a usage error. A failure throws to the CLI's error handler.
 */
export async function runAttentionCommand(
  deps: AttentionCommandDeps,
  name: AttentionOperationName,
  flags: AttentionCommandFlags,
  json: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const commands = ATTENTION_OPERATION_COMMANDS;
  const route = ATTENTION_COMMAND_ROUTES[name];
  const { get, answer, withdraw } = attentionOperations;
  switch (name) {
    case 'get':
      return execute(deps, get, commands.get, route, flags, json, env);
    case 'answer':
      return execute(deps, answer, commands.answer, route, flags, json, env);
    case 'withdraw':
      return execute(deps, withdraw, commands.withdraw, route, flags, json, env);
  }
}

/** `runAttentionCommand` over the CLI's workflow host. */
export async function attentionOperationCommand(
  host: WorkflowHost,
  name: AttentionOperationName,
  flags: AttentionCommandFlags,
  json: boolean | undefined
): Promise<number> {
  const deps = {
    queue: attentionQueueSource(host.deps.store, host.records.isolation),
    operations: host.operations,
    store: host.deps.store,
  };
  return runAttentionCommand(deps, name, flags, json);
}

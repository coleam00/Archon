// @archon-test-isolated
/**
 * The `archon:script` module over a stand-in host CLI: what it sends, how it reads the
 * host's answers and exit codes, and that its declaration type-checks a script that has
 * nothing but the declaration file.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  ForgeError,
  forge,
  HostCommandError,
  ItemWriteError,
  item,
  items,
  linkItem,
  notice,
  recordChange,
  recordLanding,
  recordTitle,
  recordMerge,
  repository,
  runResult,
  state,
  trigger,
} from './module';
import { scriptApiDeclaration } from './text';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-script-api-')));
/** The stand-in's `update/` document, and the `state` arguments it was called with. */
const stateFile = join(root, 'state.json');
const stateCalls = join(root, 'state-calls.jsonl');
const previous = process.env.ARCHON_CLI_COMMAND;
const previousRun = process.env.WORKFLOW_ID;
const previousRepository = process.env.ARCHON_RUN_REPOSITORY;

beforeAll(() => {
  const host = join(root, 'host.ts');
  // Stands in for `archon`: answers each command from the arguments and input it was handed.
  writeFileSync(
    host,
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
const stateCalls = ${JSON.stringify(stateCalls)};
const args = process.argv.slice(2);
const [command, sub] = args;
const answer = (value: unknown, code = 0): void => {
  process.stdout.write(JSON.stringify(value));
  process.exitCode = code;
};
if (command === 'forge') {
  const request = JSON.parse(readFileSync(args.at(-1)!, 'utf8'));
  if (request.silent) process.exitCode = 1;
  else if (sub === 'resolve')
    answer({ operationId: 'x', ok: true, result: { op: sub, value: request.remote.includes('unclaimed')
      ? { kind: 'none', forge: 'none' }
      : { kind: 'resolved', forge: 'github', repo: { host: 'github.com:443', path: 'team/repo', hostClaim: true },
          plugin: { name: 'github', version: '1' } } } });
  else {
    if (request.reason) process.stderr.write(request.reason);
    const itemRecord = request.unrecorded ? { itemRecord: { recorded: false, reason: 'no_merge_time' } } : {};
    const bodyStored = request.rewritten ? { bodyStored: 'differently' } : {};
    const textMasked = request.masked ? { textMasked: true } : {};
    if (request.fail)
      answer({ operationId: 'x', ok: false, error: request.retryAt
          ? { kind: 'rate_limited', message: 'limited', retryAt: request.retryAt }
          : request.remedy
            ? { kind: 'no_credential', message: 'no token' }
            : { kind: 'conflict', message: 'head moved' },
        ...(request.remedy ? { remedy: request.remedy } : {}),
        mutation: { op: sub, target: request.ref, outcome: 'refused' }, ...itemRecord, ...textMasked }, request.exit ?? 1);
    else answer({ operationId: 'x', ok: true, result: { op: sub, value: { echoed: request } }, ...itemRecord, ...bodyStored, ...textMasked }, request.exit ?? 0);
  }
} else if (command === 'state' && args[2] === 'update/unanswered' && sub === 'put') {
  appendFileSync(stateCalls, JSON.stringify(args.slice(1)) + '\\n');
  process.exitCode = 1;
} else if (command === 'state' && args[2]?.startsWith('update/')) {
  // One document that keeps what is put to it, and refuses a put at another revision.
  appendFileSync(stateCalls, JSON.stringify(args.slice(1)) + '\\n');
  const held = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { revision: 0, value: null };
  if (sub === 'get') answer(held);
  else if (Number(args[args.indexOf('--if-revision') + 1]) !== held.revision)
    answer({ ok: false, error: 'moved', code: 3, reason: 'revision_moved' }, 3);
  else {
    const next = { revision: held.revision + 1, value: JSON.parse(await Bun.stdin.text()) };
    writeFileSync(stateFile, JSON.stringify(next));
    answer(next);
  }
} else if (command === 'state' && args.includes('--held')) {
  answer({ ok: false, error: 'not held', code: 3, reason: 'lease_not_held' }, 3);
} else if (command === 'state' && sub === 'claim') {
  answer({ claimed: null, skipped: [{ name: 'a', reason: 'missing' }] }, 2);
} else if (command === 'state') {
  answer({ name: args[2], revision: 4, args: args.slice(3), stdin: await Bun.stdin.text() });
} else if (command === 'workflow' && sub === 'notice') {
  const text = args.at(-1)!;
  if (text === 'too many') answer({ ok: false, action: 'notice', refusal: { code: 'run_limit', message: 'limit reached' } }, 2);
  else writeFileSync(${JSON.stringify(join(root, 'notice.json'))}, JSON.stringify(args.slice(2)));
} else if (command === 'workflow' && sub === 'runs') {
  const runId = args[args.indexOf('--item-of') + 1];
  if (runId === 'on-item') answer({ item: { projectKey: 'acme/web', key: 'issue-7' }, answers: [{ kind: 'ruling' }] });
  else if (runId === 'no-item') answer({ ok: false, run: runId, refusal: { code: 'no_item', message: 'on no item' } }, 2);
  else answer({ ok: false, error: 'database locked' }, 1);
} else if (command === 'workflow' && sub === 'items') {
  if (args.includes('broken')) answer({ ok: false, error: 'after is not a cursor this read returned' }, 1);
  else answer({ window: { since: 'a', until: 'b' }, items: [], next: null, args: args.slice(2) });
} else if (command === 'workflow' && sub === 'result') {
  if (args[2] === 'elsewhere') answer({ ok: false, runId: args[2], refusal: { code: 'other_project', message: 'not in the project' } }, 2);
  else answer({ id: args[2], result: { kind: 'none', reason: 'it is running' }, args: args.slice(3) });
} else if (command === 'link' && sub === 'record') {
  writeFileSync(${JSON.stringify(join(root, 'link.json'))}, JSON.stringify(args.slice(2)));
  if (args.includes('self')) answer({ ok: false, refusal: { code: 'self_link', message: 'no' } }, 2);
  else answer({ ok: true, link: { id: 'link-1', kind: args[args.indexOf('--kind') + 1] }, created: true });
} else if (command === 'item' && sub === 'title-set') {
  writeFileSync(${JSON.stringify(join(root, 'write.json'))}, JSON.stringify(args));
  const title = args[args.indexOf('--title') + 1];
  if (title === 'dry') answer({ ok: false, refusal: { code: 'dry_run', message: 'not in a dry run' } }, 2);
  else if (title === '') answer({ ok: false, refusal: { code: 'input_invalid', message: 'A title needs text' } }, 2);
  else answer({ ok: true, item: { id: 'i-7', projectKey: 'acme/web', key: args[args.indexOf('--item') + 1], title } });
} else if (command === 'landing' && sub === 'record') {
  writeFileSync(${JSON.stringify(join(root, 'write.json'))}, JSON.stringify(args));
  answer({ ok: true, landing: { branch: args[args.indexOf('--branch') + 1] }, item: { projectKey: 'acme/web', key: 'issue-7' }, create: null });
} else if (command === 'item') {
  writeFileSync(${JSON.stringify(join(root, 'write.json'))}, JSON.stringify(args.slice(1)));
  if (args.includes('refused')) answer({ ok: false, refusal: { code: 'unknown_item', message: 'No item' } }, 2);
  else answer({ ok: true, answered: sub });
} else if (command === 'trigger') {
  const inputs = readFileSync(args[args.indexOf('--inputs') + 1]!, 'utf8');
  writeFileSync(${JSON.stringify(join(root, 'trigger.json'))}, JSON.stringify(args.slice(2, -2)));
  if (inputs.includes('refused')) {
    console.error('its start was refused');
    process.exitCode = 1;
  } else {
    const run = { id: inputs, status: 'running', error: null, inspectCommand: 'archon workflow get' };
    answer({ id: 'receipt-1', bindings: [{ disposition: { status: 'admitted', requestId: 'q', runId: inputs }, run }] });
  }
}
`
  );
  process.env.ARCHON_CLI_COMMAND = JSON.stringify([process.execPath, '--no-env-file', host]);
});

afterAll(async () => {
  await removeTempTree(root);
  if (previous === undefined) delete process.env.ARCHON_CLI_COMMAND;
  else process.env.ARCHON_CLI_COMMAND = previous;
  if (previousRun === undefined) delete process.env.WORKFLOW_ID;
  else process.env.WORKFLOW_ID = previousRun;
  if (previousRepository === undefined) delete process.env.ARCHON_RUN_REPOSITORY;
  else process.env.ARCHON_RUN_REPOSITORY = previousRepository;
});

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

const ref = { repo: { host: 'forge.example', path: 'team/repo' }, number: 7 };

test('forge returns the result, and a completed operation the host could not record', () => {
  expect(forge('pr.ready', { ref })).toEqual({ echoed: { ref } } as never);
  const stderr = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const reason = 'merged it but the item record could not be written: store unavailable';
    expect(forge('pr.ready', { ref, exit: 2, reason } as never)).toEqual({
      echoed: { ref, exit: 2, reason },
    } as never);
    // The host's own reason reaches the script, not a generic warning in its place.
    expect(stderr.mock.calls).toEqual([[reason]]);
    stderr.mockClear();
    // A merge that succeeded but was not recorded on the item is no failure, and is said.
    const unrecorded = 'merged it, but the forge plugin reported no merge time';
    expect(forge('pr.merge', { ref, unrecorded: true, reason: unrecorded } as never)).toEqual({
      echoed: { ref, unrecorded: true, reason: unrecorded },
    } as never);
    expect(stderr.mock.calls).toEqual([[unrecorded]]);
  } finally {
    stderr.mockRestore();
  }
});

test('a body the forge stored differently returns the result and says so on stderr', () => {
  const stderr = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const request = { ref, body: 'text  ', rewritten: true };
    expect(forge('pr.edit', request as never)).toEqual({ echoed: request } as never);
    expect(stderr.mock.calls).toEqual([
      [
        "forge pr.edit applied; the forge stored the body differently than requested, and bodyDigest is the stored body's.",
      ],
    ]);
  } finally {
    stderr.mockRestore();
  }
});

test('a write whose text was masked says so on stderr, also when it failed', () => {
  const stderr = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const request = { ref, body: 'text', masked: true };
    expect(forge('pr.edit', request as never)).toEqual({ echoed: request } as never);
    const failing = { ...request, fail: true };
    expect(thrownBy(() => forge('pr.edit', failing as never))).toBeInstanceOf(ForgeError);
    const said =
      'forge pr.edit: a known secret, or text in the format of a key, was replaced with [REDACTED] in the text of this write.';
    expect(stderr.mock.calls).toEqual([[said], [said]]);
  } finally {
    stderr.mockRestore();
  }
});

test('a refusal the host could not record on the item passes the host reason on before it throws', () => {
  const stderr = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    for (const request of [
      { ref, fail: true, exit: 2, reason: 'found it already merged, but the store failed' },
      { ref, fail: true, unrecorded: true, reason: 'the forge plugin reported no merge time' },
    ]) {
      stderr.mockClear();
      expect(thrownBy(() => forge('pr.merge', request as never))).toBeInstanceOf(ForgeError);
      expect(stderr.mock.calls).toEqual([[request.reason]]);
    }
  } finally {
    stderr.mockRestore();
  }
});

test('a forge failure is the typed error with its kind and what is known of the write', () => {
  const failure = thrownBy(() => forge('pr.ready', { ref, fail: true } as never));
  expect(failure).toBeInstanceOf(ForgeError);
  expect(failure).toMatchObject({
    op: 'pr.ready',
    kind: 'conflict',
    message: 'forge pr.ready refused: head moved',
    mutation: { outcome: 'refused', target: ref },
  });
  expect(failure).toMatchObject({ retryAt: undefined });
  // A rate limit carries when it ends, as the forge reported it.
  const retryAt = '2099-01-01T00:00:00.000Z';
  expect(thrownBy(() => forge('pr.ready', { ref, fail: true, retryAt } as never))).toMatchObject({
    kind: 'rate_limited',
    retryAt,
  });
  // The message ends with the operator's next step when the host gives one.
  const remedy = 'Connect your login.';
  expect(thrownBy(() => forge('pr.ready', { ref, fail: true, remedy } as never))).toMatchObject({
    kind: 'no_credential',
    message: 'forge pr.ready refused: no token. Connect your login.',
  });
  // No answer at all is a different error: the write may or may not have happened.
  const silent = thrownBy(() => forge('pr.ready', { ref, silent: true } as never));
  expect(silent).toBeInstanceOf(HostCommandError);
  expect(silent).toMatchObject({ command: 'forge pr.ready', exitCode: 1 });
});

test('state writes send their conditions and report a refusal by its reason', () => {
  expect(state.put('queue/a', { n: 1 }, { ifRevision: 3, lease: 'take' })).toEqual({
    ok: true,
    revision: {
      name: 'queue/a',
      revision: 4,
      args: ['--if-revision', '3', '--lease'],
      stdin: '{"n":1}',
    } as never,
  });
  expect(
    state.patch('queue/a', [{ op: 'append', path: '/log', value: 1 }], { held: true })
  ).toEqual({ ok: false, conflict: 'lease_not_held' });
  // Nothing claimable is an answer, not a failure.
  expect(state.claim([{ name: 'a', ifRevision: 1 }])).toEqual({
    claimed: null,
    skipped: [{ name: 'a', reason: 'missing' }],
  });
});

/** Runs `use` on a document never written, and returns the `state` calls the host got. */
function stateCallsOf(use: () => void): string[][] {
  rmSync(stateFile, { force: true });
  writeFileSync(stateCalls, '');
  use();
  return readFileSync(stateCalls, 'utf8')
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line) as string[]);
}

test('state.update hands a missing document over as null and returns the revision it wrote', () => {
  const seen: unknown[] = [];
  const calls = stateCallsOf(() => {
    const written = state.update<string[]>('update/a', current => {
      seen.push(current);
      return [...(current ?? []), 'first'];
    });
    expect(written).toEqual({ revision: 1, value: ['first'] } as never);
  });
  expect(seen).toEqual([null]);
  expect(calls).toEqual([
    ['get', 'update/a'],
    ['put', 'update/a', '--if-revision', '0'],
  ]);
});

test('state.update starts over on the new value when another write lands first', () => {
  const seen: unknown[] = [];
  stateCallsOf(() => {
    const written = state.update<string[]>('update/a', current => {
      seen.push(current);
      if (seen.length === 1) state.put('update/a', ['theirs'], { ifRevision: 0 });
      return [...(current ?? []), 'mine'];
    });
    expect(written).toEqual({ revision: 2, value: ['theirs', 'mine'] } as never);
  });
  expect(seen).toEqual([null, ['theirs']]);
});

test('state.update writes nothing when its function throws, is async, or returns null or nothing', () => {
  const refused = new Error('no');
  const failures: unknown[] = [];
  const calls = stateCallsOf(() => {
    for (const change of [
      (): never => {
        throw refused;
      },
      async (): Promise<string[]> => [],
      (): null => null,
      (): undefined => undefined,
    ])
      failures.push(thrownBy(() => state.update<unknown>('update/a', change)));
  });
  expect(failures).toEqual([refused, expect.any(Error), expect.any(Error), expect.any(Error)]);
  expect(calls).toEqual([
    ['get', 'update/a'],
    ['get', 'update/a'],
    ['get', 'update/a'],
    ['get', 'update/a'],
  ]);
});

test('state.update gives up with an error that names the document when every write is refused', () => {
  const get = spyOn(state, 'get').mockReturnValue({ revision: 1, value: 1 } as never);
  const put = spyOn(state, 'put').mockReturnValue({ ok: false, conflict: 'revision_moved' });
  const sleep = spyOn(Bun, 'sleepSync').mockImplementation(() => undefined);
  try {
    const failure = thrownBy(() => state.update<number>('update/busy', n => (n ?? 0) + 1));
    expect((failure as Error).message).toContain('update/busy');
    expect(put).toHaveBeenCalledTimes(50);
  } finally {
    get.mockRestore();
    put.mockRestore();
    sleep.mockRestore();
  }
});

test('state.update never repeats a write the host did not answer', () => {
  const calls = stateCallsOf(() => {
    expect(thrownBy(() => state.update('update/unanswered', () => 1))).toBeInstanceOf(
      HostCommandError
    );
  });
  expect(calls.map(([sub]) => sub)).toEqual(['get', 'put']);
});

test("state.update reads and writes the install's document with install", () => {
  const calls = stateCallsOf(() => {
    state.update('update/a', () => 1, { install: true });
  });
  expect(calls).toEqual([
    ['get', 'update/a', '--install'],
    ['put', 'update/a', '--install', '--if-revision', '0'],
  ]);
});

test('trigger.fire hands the binding its inputs in a stable order and returns the admission and the run', () => {
  expect(trigger.fire('/bindings/next.json', { b: 2, a: 1 }, { deliveryId: 'pr-7' })).toEqual({
    receiptId: 'receipt-1',
    disposition: { status: 'admitted', requestId: 'q', runId: '{"a":1,"b":2}' },
    run: { id: '{"a":1,"b":2}', status: 'running' },
  });
  expect(thrownBy(() => trigger.fire('/bindings/next.json', { order: 'refused' }))).toMatchObject({
    command: 'trigger fire',
    message: expect.stringContaining('its start was refused'),
  });
});

test('trigger.fire names the item, declines one, or leaves the host to inherit it', () => {
  const sent = (options: Parameters<typeof trigger.fire>[2]): unknown => {
    trigger.fire('/bindings/next.json', {}, options);
    return JSON.parse(readFileSync(join(root, 'trigger.json'), 'utf8'));
  };
  const binding = ['--binding', '/bindings/next.json'];
  expect(sent({ item: 'item-2' })).toEqual([...binding, '--item', 'item-2']);
  expect(sent({ item: null })).toEqual([...binding, '--no-item']);
  expect(sent({})).toEqual(binding);
});

test('trigger.fire names a rule in place of a file, and asks for priority', () => {
  trigger.fire({ rule: 'sweep' }, {}, { item: 'item-2', priority: true });
  expect(JSON.parse(readFileSync(join(root, 'trigger.json'), 'utf8'))).toEqual([
    '--rule',
    'sweep',
    '--priority',
    '--item',
    'item-2',
  ]);
});

test('trigger.fire passes the config layer and the model rebindings it was given', () => {
  const sent = (options: Parameters<typeof trigger.fire>[2]): unknown => {
    trigger.fire('/bindings/next.json', {}, options);
    return JSON.parse(readFileSync(join(root, 'trigger.json'), 'utf8'));
  };
  // The binding file, then the two choices for these starts, in the order a reader expects.
  expect(sent({ config: '/cfg/one-off.yaml', model: ['large=pi/x', '@reviewer=pi/y'] })).toEqual([
    '--binding',
    '/bindings/next.json',
    '--config',
    '/cfg/one-off.yaml',
    '--model',
    'large=pi/x',
    '--model',
    '@reviewer=pi/y',
  ]);
  expect(sent({ model: [] })).toEqual(['--binding', '/bindings/next.json']);
});

test('notice sends its text after the labels, and a refusal is the host error', () => {
  notice('-merged pull request 7', { kind: 'merged', pr: '7' });
  expect(JSON.parse(readFileSync(join(root, 'notice.json'), 'utf8'))).toEqual([
    '--json',
    '--label',
    'kind=merged',
    '--label',
    'pr=7',
    '--',
    '-merged pull request 7',
  ]);
  const refused = thrownBy(() => notice('too many'));
  expect(refused).toBeInstanceOf(HostCommandError);
  expect(refused).toMatchObject({ command: 'workflow notice', exitCode: 2 });
  expect((refused as Error).message).toEndWith(': run_limit: limit reached');
});

test("item reads this run's item, null when the run is on none, and a host failure throws", () => {
  process.env.WORKFLOW_ID = 'on-item';
  expect(item()).toEqual({
    item: { projectKey: 'acme/web', key: 'issue-7' },
    answers: [{ kind: 'ruling' }],
  } as never);
  process.env.WORKFLOW_ID = 'no-item';
  expect(item()).toBeNull();
  process.env.WORKFLOW_ID = 'broken';
  const failure = thrownBy(() => item());
  expect(failure).toBeInstanceOf(HostCommandError);
  expect((failure as Error).message).toContain('database locked');
});

test('repository reads the run repository the engine delivered, resolving a registered URL', () => {
  const read = (value: string | undefined): unknown => {
    if (value === undefined) delete process.env.ARCHON_RUN_REPOSITORY;
    else process.env.ARCHON_RUN_REPOSITORY = value;
    return repository();
  };
  // A named repository is the answer as it stands: no host call, so no host is needed.
  const cli = process.env.ARCHON_CLI_COMMAND;
  process.env.ARCHON_CLI_COMMAND = '';
  try {
    expect(read(JSON.stringify({ repo: { host: 'forge.example', path: 'team/repo' } }))).toEqual({
      host: 'forge.example',
      path: 'team/repo',
    });
    expect(read('null')).toBeNull();
  } finally {
    process.env.ARCHON_CLI_COMMAND = cli;
  }
  // The forge's own repo comes back unchanged, with its host claim.
  expect(read(JSON.stringify({ remote: 'https://github.com:443/team/repo.git' }))).toEqual({
    host: 'github.com:443',
    path: 'team/repo',
    hostClaim: true,
  });
  expect(read(JSON.stringify({ remote: 'https://unclaimed.example/team/repo' }))).toBeNull();
  for (const absent of [undefined, '']) {
    const failure = thrownBy(() => read(absent));
    expect(failure).toBeInstanceOf(HostCommandError);
  }
});

test("item writes name the run's own item, and return what the host printed", () => {
  process.env.WORKFLOW_ID = 'on-item';
  const sent = (write: () => unknown): unknown[] => {
    expect(write()).toEqual({ answered: expect.any(String) });
    return JSON.parse(readFileSync(join(root, 'write.json'), 'utf8'));
  };
  const at = '2026-11-21T10:00:00Z';
  const commit = 'a'.repeat(40);
  // An operator-table write names the item `item()` reads, by its project and key; the
  // table's `ok` is not part of the result.
  const ownItem = ['--project', 'acme/web', '--item', 'issue-7'];
  expect(sent(() => recordMerge({ change: 'https://forge/pr/7', at, commit }))).toEqual([
    'merge-record',
    ...ownItem,
    '--change',
    'https://forge/pr/7',
    '--at',
    at,
    '--commit',
    commit,
    '--json',
  ]);
  expect(sent(() => recordChange('https://forge/pr/7'))).toEqual([
    'change-record',
    ...ownItem,
    '--change',
    'https://forge/pr/7',
    '--json',
  ]);
});

test('recordTitle titles the item item() reads, by its project and key, and returns the item', () => {
  process.env.WORKFLOW_ID = 'on-item';
  expect(recordTitle('Ship the order')).toEqual({
    id: 'i-7',
    projectKey: 'acme/web',
    key: 'issue-7',
    title: 'Ship the order',
  } as never);
  expect(JSON.parse(readFileSync(join(root, 'write.json'), 'utf8'))).toEqual([
    'item',
    'title-set',
    '--project',
    'acme/web',
    '--item',
    'issue-7',
    '--title',
    'Ship the order',
    '--json',
  ]);
  // The operation's refusal is the typed error with its code.
  const invalid = thrownBy(() => recordTitle(''));
  expect(invalid).toBeInstanceOf(ItemWriteError);
  expect(invalid).toMatchObject({
    command: 'item title-set',
    exitCode: 2,
    reason: 'input_invalid',
  });
  expect((invalid as Error).message).toContain('A title needs text');
  // So is the CLI's own refusal of a write a dry run makes.
  expect(thrownBy(() => recordTitle('dry'))).toMatchObject({ exitCode: 2, reason: 'dry_run' });
  // A run on no item sends no write.
  rmSync(join(root, 'write.json'));
  process.env.WORKFLOW_ID = 'no-item';
  expect(thrownBy(() => recordTitle('Ship the order'))).toMatchObject({
    command: 'item title-set',
    exitCode: null,
    reason: 'no_item',
  });
  expect(existsSync(join(root, 'write.json'))).toBe(false);
});

test("recordLanding records its run's own item, named by project and key, and returns the landing", () => {
  process.env.WORKFLOW_ID = 'on-item';
  expect(recordLanding('feature/x')).toEqual({ branch: 'feature/x' } as never);
  expect(JSON.parse(readFileSync(join(root, 'write.json'), 'utf8'))).toEqual([
    'landing',
    'record',
    '--project',
    'acme/web',
    '--item',
    'issue-7',
    '--branch',
    'feature/x',
    '--json',
  ]);
});

test("a refused item write is the typed error with the host's reason", () => {
  process.env.WORKFLOW_ID = 'on-item';
  // An operator-table write is refused with the table's code, and on no item before any call.
  const refused = thrownBy(() => recordChange('refused'));
  expect(refused).toBeInstanceOf(HostCommandError);
  expect(refused).toMatchObject({
    name: 'ItemWriteError',
    command: 'item change-record',
    exitCode: 2,
    reason: 'unknown_item',
  });
  process.env.WORKFLOW_ID = 'no-item';
  expect(thrownBy(() => recordMerge({ change: 'pr', at: 'now' }))).toMatchObject({
    name: 'ItemWriteError',
    command: 'item merge-record',
    reason: 'no_item',
  });
});

test("linkItem links the run's own item, read with item(), by its project and key", () => {
  process.env.WORKFLOW_ID = 'on-item';
  const sent = (): unknown => JSON.parse(readFileSync(join(root, 'link.json'), 'utf8'));
  const own = ['--project', 'acme/web'];
  expect(linkItem({ kind: 'part_of', to: 'parent' })).toEqual({
    id: 'link-1',
    kind: 'part_of',
    created: true,
  } as never);
  expect(sent()).toEqual([
    ...own,
    '--item',
    'issue-7',
    '--kind',
    'part_of',
    '--to',
    'parent',
    '--json',
  ]);
  linkItem({ kind: 'depends_on', from: 'child' });
  expect(sent()).toEqual([
    ...own,
    '--item',
    'child',
    '--kind',
    'depends_on',
    '--to',
    'issue-7',
    '--json',
  ]);

  const refused = thrownBy(() => linkItem({ kind: 'part_of', to: 'self' }));
  expect(refused).toBeInstanceOf(ItemWriteError);
  expect(refused).toMatchObject({ command: 'link record', exitCode: 2, reason: 'self_link' });

  // A run on no item is refused before anything is written.
  writeFileSync(join(root, 'link.json'), 'null');
  process.env.WORKFLOW_ID = 'no-item';
  expect(thrownBy(() => linkItem({ kind: 'part_of', to: 'parent' }))).toMatchObject({
    command: 'link record',
    exitCode: null,
    reason: 'no_item',
  });
  expect(sent()).toBeNull();
});

test('items hands its query to the host command and returns the page it printed', () => {
  expect(items({ since: '7d', limit: 50 })).toEqual({
    window: { since: 'a', until: 'b' },
    items: [],
    next: null,
    args: ['--json', '--since', '7d', '--limit', '50'],
  } as never);
  expect((items({ after: 'cursor' }) as unknown as { args: string[] }).args).toEqual([
    '--json',
    '--after',
    'cursor',
  ]);
  const failure = thrownBy(() => items({ after: 'broken' }));
  expect(failure).toBeInstanceOf(HostCommandError);
  expect((failure as Error).message).toContain('not a cursor');
});

test("runResult reads a run in this run's project, and a refusal or a container run throws", () => {
  process.env.WORKFLOW_ID = 'reader';
  expect(runResult('given')).toEqual({
    id: 'given',
    result: { kind: 'none', reason: 'it is running' },
    args: ['--project-of', 'reader', '--json'],
  } as never);
  const refused = thrownBy(() => runResult('elsewhere'));
  expect(refused).toBeInstanceOf(HostCommandError);
  expect(refused).toMatchObject({ command: 'workflow result', exitCode: 2 });
  expect((refused as Error).message).toEndWith(': other_project: not in the project');
  const cli = process.env.ARCHON_CLI_COMMAND;
  delete process.env.ARCHON_CLI_COMMAND;
  try {
    const noHost = thrownBy(() => runResult('given'));
    expect(noHost).toBeInstanceOf(HostCommandError);
    expect(noHost).toMatchObject({ command: 'workflow result', exitCode: null });
  } finally {
    process.env.ARCHON_CLI_COMMAND = cli;
  }
});

test('the declaration alone type-checks a script against the forge and state contracts', () => {
  const declaration = join(root, 'archon-script.d.ts');
  const script = join(root, 'script.ts');
  writeFileSync(declaration, scriptApiDeclaration);
  writeFileSync(
    script,
    `import { ForgeError, ItemWriteError, forge, input, item, linkItem, outcomes, recordChange, recordLanding, recordMerge, recordTitle, runResult, state, trigger } from 'archon:script';
const repo = { host: 'forge.example', path: 'team/repo' };
const view = forge('pr.view', { selector: { kind: 'number', ref: { repo, number: 7 } } });
export const head: string | undefined = view?.pr.head;
export const name: string = input('name');
// @ts-expect-error a request field the forge does not define
forge('pr.view', { selector: { kind: 'title', title: 'x' } });
// @ts-expect-error an operation the forge does not define
forge('pr.delete', {});
// @ts-expect-error a result field the forge does not return
export const missing = view?.pr.nope;
export function outcome(error: unknown): 'refused' | 'verification_failed' | 'outcome_unknown' | undefined {
  return error instanceof ForgeError && error.kind !== 'timeout' ? error.mutation?.outcome : undefined;
}
const written = state.put('queue/a', {}, { ifRevision: 0 });
export const conflict: 'revision_moved' | 'lease_held' | 'lease_not_held' | number = written.ok
  ? written.revision.revision
  : written.conflict;
// @ts-expect-error a put names the revision it replaces
state.put('queue/a', {});
export const ledger: number = state.update('ledger', (seen: string[] | null) => [...(seen ?? []), 'a']).revision;
// @ts-expect-error the change function is synchronous
state.update('ledger', async (seen: string[] | null) => [...(seen ?? []), 'a']);
export const states: string[] = outcomes().nodes.map(node => node.state);
export const started: string | undefined = trigger.fire('binding.json').disposition?.requestId;
export const created: boolean = linkItem({ kind: 'part_of', to: 'parent' }).created;
// @ts-expect-error a link names one other end, not both
linkItem({ kind: 'part_of', to: 'a', from: 'b' });
export const first: string = recordMerge({ change: 'pr', at: 'now' }).merge.change;
export const lands: string = recordLanding('feature/x').branch;
export const proposed: string = recordChange('pr').change;
export const titled: string | null | undefined = recordTitle('Ship the order').title;
export function refusal(error: unknown): string | undefined {
  return error instanceof ItemWriteError ? error.reason : undefined;
}
const read = runResult('run-1');
export const ended: string | null = read.outcome;
// @ts-expect-error a run that has not completed has no outcome
export const always: string = read.outcome;
export const returned: unknown = read.result.kind === 'result' ? read.result.value : read.result.reason;
// @ts-expect-error a run with no result carries no value
export const nothing = runResult('run-1').result.value;
export const rulings: string[] = (item()?.answers ?? []).flatMap(answer =>
  answer.kind === 'ruling' && answer.withdrawn === null ? [answer.text] : []
);
export const cost: number | null | undefined = item()?.spend.usd;
export const coverage: number | null | undefined = item()?.spend.coverage.usd.expectedNodes;
export const source: string | undefined = item()?.spend.coverage.usd.gaps[0]?.reason;
`
  );
  const program = ts.createProgram([script, declaration], {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  });
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  expect(diagnostics).toEqual([]);
});

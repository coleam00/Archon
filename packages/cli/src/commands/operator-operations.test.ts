// @archon-test-isolated
/**
 * A new operation gets its CLI command from its table entry, and the CLI holds only its text. The
 * `echo` fixture, handed to `runCli` as the table it serves, is parsed with the flags its entry
 * declares, selected, gated, checked and run through the CLI's own dispatch, and printed with the
 * operator envelope and exit codes.
 */
import { expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  echoOperations,
  tallyOperations,
  wordOperations,
} from '@archon/core/operations/operation.test-fixture';
import { kebab } from '@archon/core/operations/operation-names';
import {
  parseOperationInput,
  type AnyOperation,
  type CliInputFlag,
} from '@archon/core/operations/operation';
import { type CliOperations, operationSpec, operationUsage } from '../routes/operator-operations';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { captureCli, captureCommand } from '../test-support/command';
import { createCliWorkflowHost } from '../utils/workflow-host';
import {
  OPERATOR_TEXT,
  runOperationCommand,
  type OperationCommandDeps,
  type OperationTexts,
} from './operator-operations';
import { cliSurface } from '../test-support/operation-surface';
import { operationTextStore } from '../test-support/operation-text-store';

const track = trackTempRoots();

const ECHO_TEXT: OperationTexts<typeof echoOperations> = {
  testEcho: { text: async ({ value }) => value },
};

/** The fixture table, served over a CLI workflow host as the operator table is. */
const echoCli: CliOperations<typeof echoOperations> = {
  declarations: echoOperations,
  run: async (route, name) =>
    runOperationCommand(
      echoOperations,
      ECHO_TEXT,
      { store: (await createCliWorkflowHost()).deps.store },
      name,
      route.values,
      route.json
    ),
};

async function echo(...args: string[]) {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-echo-cli-')));
  const run = await captureCli(
    ['test', 'echo', ...args, '--cwd', home],
    { ARCHON_HOME: home },
    {},
    echoCli
  );
  return { ...run, home };
}

test('its declared flag carries its input, and its result prints flat beside ok', async () => {
  const { status, stdout } = await echo('--value', 'x', '--json');
  expect(JSON.parse(stdout)).toEqual({ ok: true, value: 'x' });
  expect(status).toBe(0);
});

test('a repeatable key=value flag fills a map, split at the first =', async () => {
  const { status, stdout } = await echo('--value', 'x', '--tag', 'a=1', '--tag', 'b=c=d', '--json');
  expect(JSON.parse(stdout)).toEqual({ ok: true, value: 'x', tag: { a: '1', b: 'c=d' } });
  expect(status).toBe(0);
  const bare = await echo('--value', 'x', '--tag', 'hunter2', '--json');
  expect(JSON.parse(bare.stdout).error).toBe("--tag takes <k=v>; number 1 has no '='.");
  expect(bare.status).toBe(1);
  const twice = await echo('--value', 'x', '--tag', 'a=1', '--tag', 'a=2', '--json');
  expect(JSON.parse(twice.stdout).error).toBe("--tag names 'a' twice.");
  expect(twice.status).toBe(1);
});

test('a pairs flag spelled its own way takes key=path pairs from files beside it', async () => {
  const dir = track(await mkdtemp(join(tmpdir(), 'archon-echo-note-')));
  await writeFile(join(dir, 'brief.md'), 'line one\n\nline two\n');
  const { status, stdout } = await echo(
    '--value',
    'x',
    '--note',
    'a=1',
    '--note-file',
    `b=${join(dir, 'brief.md')}`,
    '--json'
  );
  // The file's exact content, not trimmed; the CLI read it, so the operation gets text.
  expect(JSON.parse(stdout)).toEqual({
    ok: true,
    value: 'x',
    notes: { a: '1', b: 'line one\n\nline two\n' },
  });
  expect(status).toBe(0);
  const both = await echo(
    '--value',
    'x',
    '--note',
    'b=1',
    '--note-file',
    `b=${join(dir, 'brief.md')}`,
    '--json'
  );
  expect(JSON.parse(both.stdout).error).toBe(
    "'b' is given by both --note and --note-file: give it once."
  );
  expect(both.status).toBe(1);
  const missing = await echo('--value', 'x', '--note-file', `b=${join(dir, 'gone.md')}`, '--json');
  expect(JSON.parse(missing.stdout).error).toContain('--note-file b cannot read');
  expect(missing.status).toBe(1);
});

test('a document flag reads a YAML or JSON file into the value', async () => {
  const dir = track(await mkdtemp(join(tmpdir(), 'archon-echo-doc-')));
  await writeFile(join(dir, 'doc.yaml'), 'assistant: claude\ntiers:\n  small: haiku\n');
  await writeFile(join(dir, 'doc.json'), '{"assistant": "codex"}');
  await writeFile(join(dir, 'empty.yaml'), '');
  await writeFile(join(dir, 'bad.yaml'), 'a: [unclosed\n');
  const yaml = await echo('--value', 'x', '--doc', join(dir, 'doc.yaml'), '--json');
  expect(JSON.parse(yaml.stdout).doc).toEqual({ assistant: 'claude', tiers: { small: 'haiku' } });
  const json = await echo('--value', 'x', '--doc', join(dir, 'doc.json'), '--json');
  expect(JSON.parse(json.stdout).doc).toEqual({ assistant: 'codex' });
  const empty = await echo('--value', 'x', '--doc', join(dir, 'empty.yaml'), '--json');
  expect(JSON.parse(empty.stdout).doc).toEqual({});
  const bad = await echo('--value', 'x', '--doc', join(dir, 'bad.yaml'), '--json');
  expect(JSON.parse(bad.stdout).error).toContain('--doc is not YAML or JSON');
  expect(bad.status).toBe(1);
});

test('an integer flag carries a whole number; other text is a usage error naming the flag', async () => {
  const { status, stdout } = await echo('--value', 'x', '--times', '3', '--json');
  expect(JSON.parse(stdout)).toEqual({ ok: true, value: 'xxx' });
  expect(status).toBe(0);
  // Only an optional sign and decimal digits: not a JavaScript numeral, not padded text.
  for (const times of ['three', '', '1.5', '1s', '0x10', '1e1', ' 5', '5.0']) {
    const refused = await echo('--value', 'x', '--times', times, '--json');
    expect(JSON.parse(refused.stdout)).toEqual({
      ok: false,
      error: `--times <n> takes a whole number, not '${times}'.`,
    });
    expect(refused.status).toBe(1);
  }
  const signed = await echo('--value', 'x', '--times', '+2', '--json');
  expect(JSON.parse(signed.stdout)).toEqual({ ok: true, value: 'xx' });
  // A negative number gets past the flag; its range is the input schema's to refuse.
  const negative = await echo('--value', 'x', '--times=-1', '--json');
  expect(JSON.parse(negative.stdout)).toMatchObject({ refusal: { code: 'input_invalid' } });
  expect(negative.status).toBe(2);
});

test('an operation whose every input is optional runs with no input', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-capacity-cli-')));
  const table = { capacityList: operatorOperations.capacityList };
  const deps: OperationCommandDeps<typeof table> = {
    store: operationTextStore(),
    drainQueuedStarts: async () => ({
      hostIds: [],
      refusedStarts: [],
      retryingStarts: [],
      failures: [],
    }),
    capacity: { store: { listResourceSlots: async () => [] } },
  };
  const { status, stdout } = await captureCommand({ ARCHON_HOME: home }, () =>
    runOperationCommand(table, OPERATOR_TEXT, deps, 'capacityList', {}, true)
  );
  expect(JSON.parse(stdout)).toEqual({ ok: true, resources: [], attempts: [] });
  expect(status).toBe(0);
});

test('--data-file carries its input as JSON', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-echo-cli-')));
  const file = join(home, 'input.json');
  await writeFile(file, JSON.stringify({ value: 'x' }));
  const { status, stdout } = await captureCli(
    ['test', 'echo', '--data-file', file, '--json', '--cwd', home],
    { ARCHON_HOME: home },
    {},
    echoCli
  );
  expect(JSON.parse(stdout)).toEqual({ ok: true, value: 'x' });
  expect(status).toBe(0);
});

test('its typed refusal and an input its schema refuses exit 2 with the refusal', async () => {
  const refused = await echo('--value', 'no', '--json');
  expect(JSON.parse(refused.stdout)).toEqual({
    ok: false,
    refusal: { code: 'echo_refused', message: "The echo refuses 'no'." },
  });
  expect(refused.status).toBe(2);
  const invalid = await echo('--value', '', '--json');
  expect(JSON.parse(invalid.stdout)).toMatchObject({
    ok: false,
    refusal: { code: 'input_invalid' },
  });
  expect(invalid.status).toBe(2);
});

test('a flag it does not read, a positional, or no input at all is a usage error', async () => {
  const stray = await echo('--value', 'x', '--ref', 'r', '--json');
  expect(JSON.parse(stray.stdout).error).toContain('--ref does not apply');
  expect(stray.status).toBe(1);
  const positional = await echo('extra', '--value', 'x', '--json');
  expect(JSON.parse(positional.stdout).error).toContain("'extra' does not apply");
  expect(positional.status).toBe(1);
  const none = await echo('--json');
  expect(JSON.parse(none.stdout)).toEqual({
    ok: false,
    error: `Missing --value <value>.\n${operationUsage(echoOperations.testEcho.cli)}`,
  });
  expect(none.status).toBe(1);
});

test('a flag left out is a usage error naming it, even beside a malformed value', async () => {
  for (const times of ['3', '0']) {
    const { status, stdout } = await echo('--times', times, '--json');
    expect(JSON.parse(stdout)).toEqual({
      ok: false,
      error: `Missing --value <value>.\n${operationUsage(echoOperations.testEcho.cli)}`,
    });
    expect(status).toBe(1);
  }
});

test('a choice names the flags that complete the half given, and refuses both halves', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-resume-cli-')));
  const table = { runResume: operatorOperations.runResume };
  // Neither input reaches the operation, so its deps are never read.
  const deps = {} as OperationCommandDeps<typeof table>;
  const resume = async (flags: Record<string, string>) => {
    const { status, stdout } = await captureCommand({ ARCHON_HOME: home }, () =>
      runOperationCommand(table, OPERATOR_TEXT, deps, 'runResume', flags, true)
    );
    return { status, printed: JSON.parse(stdout) as unknown };
  };
  const usage = operationUsage(table.runResume.cli);
  expect(await resume({ item: 'x' })).toEqual({
    status: 1,
    printed: { ok: false, error: `Missing --project <project>.\n${usage}` },
  });
  expect(await resume({})).toEqual({
    status: 1,
    printed: {
      ok: false,
      error: `Missing --run <run-id>, or --project <project> and --item <key>.\n${usage}`,
    },
  });
  expect(await resume({ run: 'r', item: 'x' })).toMatchObject({
    status: 2,
    printed: { ok: false, refusal: { code: 'input_invalid' } },
  });
});

test('every choice of an operator command names the flags left out, and refuses both sides', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-choice-cli-')));
  // No input here reaches an operation, so its deps are never read.
  const deps = {} as OperationCommandDeps<typeof operatorOperations>;
  const call = async (name: keyof typeof OPERATOR_TEXT, flags: Record<string, unknown>) => {
    const { status, stdout } = await captureCommand({ ARCHON_HOME: home }, () =>
      runOperationCommand(operatorOperations, OPERATOR_TEXT, deps, name, flags, true)
    );
    return { status, printed: JSON.parse(stdout) as unknown };
  };

  const leftOut = [
    ['projectSet', { project: 'p' }, '--base-branch <name>, or --clear-base-branch'],
    ['projectAdd', { name: 'x' }, '--path <path>'],
    ['projectAdd', {}, '--url <url>, or --path <path>'],
    ['holdSet', { reason: 'x' }, '--project <id|name|key>, or --install'],
    ['holdSet', { item: 'k' }, '--project <id|name|key>'],
    // Only one variant takes the until flag, and it is the one that lacks a key.
    ['holdSet', { project: 'p', 'until-item': 'x' }, '--item <key>'],
    ['holdWithdraw', { 'set-id': 's' }, '--project <id|name|key>, or --install, or --run <run-id>'],
    ['attentionLabel', { ref: 'r' }, '--set <k=v>, or --unset <k>'],
    ['attentionLabel', { set: ['a=b'], unset: ['c'] }, '--ref <ref>'],
    ['credentialUse', { vendor: 'x' }, '--name <name>, or --clear'],
    ['credentialUse', { clear: true }, '--vendor <vendor>'],
  ] as const;
  for (const [name, flags, missing] of leftOut)
    expect(await call(name, flags)).toEqual({
      status: 1,
      printed: {
        ok: false,
        error: `Missing ${missing}.\n${operationUsage(operatorOperations[name].cli)}`,
      },
    });

  const bothSides = [
    ['projectSet', { project: 'p', 'base-branch': 'b', 'clear-base-branch': true }],
    ['projectAdd', { url: 'https://example.com/a/b', path: '/x' }],
    ['holdSet', { project: 'p', install: true }],
    ['holdWithdraw', { project: 'p', run: 'r' }],
    ['attentionLabel', { ref: 'r', set: ['a=b'], unset: ['a'] }],
    ['credentialUse', { vendor: 'x', name: 'n', clear: true }],
  ] as const;
  for (const [name, flags] of bothSides)
    expect(await call(name, flags)).toMatchObject({
      status: 2,
      printed: { ok: false, refusal: { code: 'input_invalid' } },
    });
});

/** A value of each flag kind. One its field's format refuses is a malformed value, not a flag left out. */
const SAMPLE: Record<CliInputFlag['kind'], unknown> = {
  string: 'x',
  path: '/x',
  integer: 1,
  boolean: true,
  strings: ['x'],
  pairs: { x: 'x' },
  document: {},
  secret: 'x',
};

/** What each variant of the input finds wrong in `raw`; a flat input is one variant. */
function refusedVariants({ input }: AnyOperation, raw: unknown) {
  const issues = input.safeParse(raw).error?.issues ?? [];
  const choice = issues.find(issue => issue.code === 'invalid_union' && !issue.path.length);
  return choice?.code === 'invalid_union' ? choice.errors : [issues];
}

test('at every operator operation, a call that leaves a flag out names flags that complete it', () => {
  const unnamed: string[] = [];
  for (const operation of Object.values<AnyOperation>(operatorOperations)) {
    const sample = new Map<string, unknown>(
      Object.entries(operation.cli.input).flatMap(([key, flag]) =>
        flag === undefined ? [] : [[key, SAMPLE[flag.kind]] as const]
      )
    );
    // The flags of each call: none, each alone, then those with each way its refusal names.
    const calls: string[][] = [[], ...[...sample.keys()].map(key => [key])];
    for (const given of calls) {
      const raw = Object.fromEntries(given.map(key => [key, sample.get(key)]));
      const parsed = parseOperationInput(operation, raw);
      if (parsed.ok) continue;
      // A way that asks for a key no flag carries cannot be completed, so it is not walked.
      const ways = parsed.missing.filter(way => way.every(key => sample.has(key)));
      calls.push(...ways.map(way => [...given, ...way]));
      // Naming no flag is right only when some variant of the input complains of nothing but
      // values the call gave.
      const onlyMalformed = refusedVariants(operation, raw).some(variant =>
        variant.every(({ path }) => given.includes(String(path[0])))
      );
      const named =
        parsed.missing.length > 0 ? ways.length === parsed.missing.length : onlyMalformed;
      if (!named)
        unnamed.push(`${operation.name} ${JSON.stringify(raw)}: ${parsed.refusal.message}`);
    }
  }
  expect(unnamed).toEqual([]);
});

const TALLY_TEXT: OperationTexts<typeof tallyOperations> = {
  testTally: { text: async ({ atMost }) => String(atMost) },
  testTallyEvery: { text: async ({ includeHidden }) => String(includeHidden) },
};

/** The two `tally` operations on one command, served as the operator table is. */
const tallyCli: CliOperations<typeof tallyOperations> = {
  declarations: tallyOperations,
  run: async (route, name) =>
    runOperationCommand(
      tallyOperations,
      TALLY_TEXT,
      { store: (await createCliWorkflowHost()).deps.store },
      name,
      route.values,
      route.json
    ),
};

async function tally(...args: string[]) {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-tally-cli-')));
  const file = join(home, 'input.json');
  const withFile = args.map(arg => (arg === '<file>' ? file : arg));
  const data = args.indexOf('<file>');
  if (data !== -1) await writeFile(file, args[data + 1] ?? '');
  const argv = data === -1 ? withFile : withFile.filter((_, index) => index !== data + 1);
  const run = await captureCli(
    ['test', 'tally', ...argv, '--json', '--cwd', home],
    { ARCHON_HOME: home },
    {},
    tallyCli
  );
  return { status: run.status, printed: JSON.parse(run.stdout) as Record<string, unknown> };
}

test("an operation's usage is derived from its declaration as one flat flag list", () => {
  expect(operationSpec(echoOperations.testEcho.cli)).toBe(
    'test echo --value <value> [--times <n>] [--tag <k=v>]... [--note <k=text>]... [--note-file <k=path>]... [--doc <path>] [--data-file <path|->] [--as <name>] [--json]'
  );
  // A flag the call must give, or that selects the operation, is bare; the rest are bracketed.
  // An operation that does not record a declared name (no `takesAs`) does not offer --as.
  expect(operationSpec(tallyOperations.testTally.cli)).toBe(
    'test tally --at-most <n> [--data-file <path|->] [--json]'
  );
});

test('the flag an operation is selected by runs it', async () => {
  expect(await tally('--at-most', '3')).toEqual({ status: 0, printed: { ok: true, atMost: 3 } });
});

test('a mode flag selects its operation, which runs on no input when all of it is optional', async () => {
  expect(await tally('--tally-all')).toEqual({
    status: 0,
    printed: { ok: true, includeHidden: false },
  });
  // A camelCase input key is its flag in kebab case.
  expect(await tally('--tally-all', '--include-hidden')).toEqual({
    status: 0,
    printed: { ok: true, includeHidden: true },
  });
  const flag: 'include-hidden' = kebab('includeHidden');
  expect(flag).toBe('include-hidden');
});

test('a mode flag wins over --data-file, which alone selects the other operation', async () => {
  expect(await tally('--tally-all', '--data-file', '<file>', '{"includeHidden":true}')).toEqual({
    status: 0,
    printed: { ok: true, includeHidden: true },
  });
  expect(await tally('--data-file', '<file>', '{"atMost":2}')).toEqual({
    status: 0,
    printed: { ok: true, atMost: 2 },
  });
});

test('--as is taken where the operation records the name, and refused where it would be dropped', async () => {
  const taken = await echo('--value', 'x', '--as', 'bob', '--json');
  expect(taken.status).toBe(0);
  const refused = await tally('--at-most', '3', '--as', 'bob');
  expect(refused.status).toBe(1);
  expect(String(refused.printed.error)).toContain('--as does not apply');
});

test('a --data-file key in its flag spelling is refused naming the input key it means', async () => {
  const { status, printed } = await tally('--data-file', '<file>', '{"at-most":2}');
  expect(status).toBe(2);
  const refusal = printed.refusal as { code: string; message: string };
  expect(refusal.code).toBe('input_invalid');
  expect(refusal.message).toContain('"atMost", not "at-most"');
});

test('a key left out of --data-file is refused by its key, not as a flag', async () => {
  expect(await tally('--data-file', '<file>', '{}')).toEqual({
    status: 2,
    printed: {
      ok: false,
      refusal: { code: 'input_invalid', message: 'missing required input: atMost' },
    },
  });
});

test("a flag only the command's other operation reads is refused with the usage", async () => {
  const mixed = await tally('--tally-all', '--at-most', '3');
  expect(mixed.status).toBe(1);
  expect(String(mixed.printed.error)).toContain('--at-most does not apply');
  const stray = await tally('--at-most', '3', '--include-hidden');
  expect(stray.status).toBe(1);
  expect(String(stray.printed.error)).toContain('--include-hidden does not apply');
});

const WORD_TEXT: OperationTexts<typeof wordOperations> = {
  testShow: { text: async ({ value }) => value },
};

/** `test show <value>`, whose one input is the word after the command. */
const wordCli: CliOperations<typeof wordOperations> = {
  declarations: wordOperations,
  run: async (route, name) =>
    runOperationCommand(
      wordOperations,
      WORD_TEXT,
      { store: (await createCliWorkflowHost()).deps.store },
      name,
      route.values,
      route.json
    ),
};

test('an input an address takes as its word is given by exactly one word, and by no flag', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-word-cli-')));
  const file = join(home, 'input.json');
  await writeFile(file, '{"value":"y"}');
  const show = async (...args: string[]) => {
    const argv = ['test', 'show', ...args, '--json', '--cwd', home];
    const { status, stdout } = await captureCli(argv, { ARCHON_HOME: home }, {}, wordCli);
    return { status, printed: JSON.parse(stdout) as Record<string, unknown> };
  };
  const usage = 'test show <value> [--whole] [--data-file <path|->] [--json]';
  expect(operationSpec(wordOperations.testShow.cli)).toBe(usage);
  expect(await show('x', '--whole')).toEqual({
    status: 0,
    printed: { ok: true, value: 'x', whole: true },
  });
  expect(await show('--data-file', file)).toEqual({
    status: 0,
    printed: { ok: true, value: 'y', whole: false },
  });
  for (const [says, ...args] of [
    ['<value>'],
    ["'z' does not apply to this command", 'x', 'z'],
    ['--value', '--value', 'x'],
    ['--data-file', 'x', '--data-file', file],
  ] as const) {
    const { status, printed } = await show(...args);
    expect({ args, status }).toEqual({ args, status: 1 });
    expect(String(printed.error)).toContain(says);
  }
});

test('a conformance call made while another still runs gets its own result', async () => {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-echo-turns-')));
  const { call } = cliSurface(
    echoOperations,
    ECHO_TEXT,
    { store: operationTextStore() },
    home,
    track
  );
  // As when the runner stops a test at its time limit: its call is still running.
  const [left, next] = await Promise.all([
    call('testEcho', { value: 'left' }),
    call('testEcho', { value: 'next' }),
  ]);
  expect(left).toEqual({ ok: true, result: { value: 'left' } });
  expect(next).toEqual({ ok: true, result: { value: 'next' } });
});

/** GitHub settings that only a host that executes workflows loads, and refuses: App and PAT mode. */
const CONFLICTING_GITHUB = { GITHUB_APP_ID: '1', GH_TOKEN: 'fake-token-value', GITHUB_TOKEN: '' };

/** A home with one folder project, `repo`, and the CLI on it, with `env` over quiet settings. */
async function repoInstall() {
  const home = track(await mkdtemp(join(tmpdir(), 'archon-drain-not-run-')));
  const quiet = { ARCHON_HOME: home, ARCHON_USER_ID: 'operator', ARCHON_TRIGGER_HOST: 'host' };
  const cli = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    captureCli([...args, '--cwd', home], { ...quiet, GITHUB_APP_ID: '', GH_TOKEN: '', ...env });
  const folder = track(await mkdtemp(join(tmpdir(), 'archon-drain-not-run-repo-')));
  const added = await cli(['project', 'add', '--path', folder, '--folder', '--name', 'repo']);
  expect(added.status).toBe(0);
  return { home, cli };
}

/** Each write a drain follows: what it needs set first, and what shows it was made. */
const DRAINED_WRITES = [
  {
    write: ['hold', 'withdraw', '--project', 'repo', '--item', 'my item'],
    first: ['hold', 'set', '--project', 'repo', '--item', 'my item'],
    says: ['Withdrew the hold on item my item', 'The hold is withdrawn, but the drain after it'],
    result: { withdrawn: 'hold' },
    read: ['hold', 'list'],
    shows: 'No hold is set.',
  },
  {
    write: ['hold', 'allow', '--project', 'repo', '--item', 'other'],
    first: ['hold', 'set', '--project', 'repo'],
    says: ['item other in project repo is allowed', 'The allow is set, but the drain after it'],
    result: { alreadySet: false },
    read: ['hold', 'list'],
    shows: 'Allowed: item other in project repo',
  },
  {
    write: ['capacity', 'set', '--resource', 'foo', '--limit', '3'],
    first: undefined,
    says: ['Set foo to 3 runs at once', 'foo is set to 3, but the drain after it'],
    result: { resource: 'foo', limit: 3 },
    read: ['capacity', 'list'],
    shows: 'foo: 0 of 3 held',
  },
];

for (const { write, first, says, result, read, shows } of DRAINED_WRITES) {
  const command = write.slice(0, 2).join(' ');

  test(`${command} says the change stands when the drain after it cannot run`, async () => {
    const { cli } = await repoInstall();
    if (first) expect((await cli(first)).status).toBe(0);
    const { status, stdout } = await cli(write, CONFLICTING_GITHUB);
    for (const text of says) expect(stdout).toContain(text);
    expect(stdout).toContain('The cause: GitHub adapter misconfigured');
    expect(stdout).toContain('archon trigger drain --host <host>');
    expect(stdout).not.toContain('a trigger file did not read');
    expect(status).toBe(0);
    expect((await cli(read)).stdout).toContain(shows);
  });

  test(`${command} --json returns its result with the drain's cause in failures`, async () => {
    const { cli } = await repoInstall();
    if (first) expect((await cli(first)).status).toBe(0);
    const { status, stdout } = await cli([...write, '--json'], CONFLICTING_GITHUB);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      ...result,
      drainedHosts: [],
      failures: [{ notRun: true, error: expect.stringContaining('GitHub adapter misconfigured') }],
    });
    expect(status).toBe(0);
    expect((await cli(read)).stdout).toContain(shows);
  });
}

test('a drain that cannot run reports its cause with credentials masked', async () => {
  const { home, cli } = await repoInstall();
  // The parse error repeats what the file holds, which is a secret-named variable's value.
  await writeFile(join(home, 'trigger-host.json'), 'scratchsecretvalue');
  const { stdout, stderr } = await cli(['capacity', 'set', '--resource', 'foo', '--limit', '3'], {
    ARCHON_TRIGGER_HOST: '',
    SCRATCH_TOKEN: 'scratchsecretvalue',
  });
  expect(stdout).toContain('foo is set to 3, but the drain after it could not run');
  expect(stdout).toContain('[REDACTED]');
  expect(stdout + stderr).not.toContain('scratchsecretvalue');
});

test('withdrawing a hold that is not set is refused, also when a drain could not run', async () => {
  const { cli } = await repoInstall();
  const withdrawn = await cli(
    ['hold', 'withdraw', '--project', 'repo', '--item', 'never held', '--json'],
    CONFLICTING_GITHUB
  );
  expect(JSON.parse(withdrawn.stdout)).toMatchObject({
    ok: false,
    refusal: { code: 'nothing_to_withdraw' },
  });
  expect(withdrawn.status).toBe(2);
});

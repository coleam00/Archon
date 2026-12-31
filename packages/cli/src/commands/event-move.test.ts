/**
 * `archon event move` on an install whose old sources file serves two projects: every binding
 * arrives as it was, what was seen stays seen, and nothing goes on naming the old file.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { githubSourceBinding } from '@archon/adapters/forge/github/source-config';
import { bundledSourcePlugins } from '@archon/adapters/sources/bundled';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { readEventFiles, removeEventFile } from '@archon/core/workflows/event-files';
import { unrecorded } from '@archon/core/workflows/event-files.test-fixture';
import { createEventSet } from '@archon/core/workflows/event-set';
import { seenMarkerAcceptance } from '@archon/core/workflows/seen-markers';
import {
  createItemWaitObserver,
  createWebhookSourceHost,
} from '@archon/core/workflows/source-plugins';
import { createSqlWorkflowHost } from '@archon/core/workflows/sql-host';
import { findOrCreateUserByPlatformIdentity } from '@archon/core/db/users';
import { removeTempTree } from '@archon/paths/test-utils';
import { inspectInstalledSchedule, installNativeSchedule } from '../triggers/native-schedule';
import { moveEventSources } from './event-move';
import { workflowWakeScheduleConfig, workflowWakeScheduleTarget } from './wake-schedule';

const saved = { ...process.env };
let root: string;
let home: string;
let oldFile: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-event-move-')));
  home = join(root, 'home');
  oldFile = join(root, 'sources.json');
  await mkdir(home);
  Object.assign(process.env, { ARCHON_HOME: home, DATABASE_URL: '', ARCHON_WEBHOOK_SOURCES: '' });
  resetDatabase();
});
afterEach(async () => {
  await closeDatabase();
  for (const key of ['ARCHON_HOME', 'DATABASE_URL', 'ARCHON_WEBHOOK_SOURCES'])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  // Last: Windows removes no tree that holds an open database.
  await removeTempTree(root);
});

/** One project's bindings as `pack bindings --labellers` wrote them and an operator copied them. */
const projectBindings = (project: string, runAsUserId = 'operator') => {
  const repository = { host: 'github.com', path: `acme/${project}` };
  const shared = {
    ...{ hostId: 'host', runAsUserId, overlap: 'queue' },
    launch: {
      cwd: `/srv/${project}`,
      workflowName: 'intake',
      inputs: { repo: project },
      isolation: { kind: 'worktree' },
    },
  };
  return [
    {
      bindingId: `${project}-intake`,
      ...{ ...shared, resource: `${project}:intake` },
      selector: {
        kind: 'label.changed',
        actions: ['added'],
        repository,
        predicates: [
          { field: 'label.name', equals: 'factory' },
          { field: 'label.actor.login', in: ['Wirasm', 'octo'] },
        ],
      },
      item: { field: 'subject.number', prefix: 'issue-' },
      inputMapping: { number: { source: 'field', field: 'subject.number' } },
    },
    {
      bindingId: `${project}-settled`,
      ...{ ...shared, resource: `${project}:host` },
      selector: { kind: 'checks.settled', actions: ['settled'], repository },
      inputMapping: {},
      wake: { workflow: 'host', wait: 'checks', about: { field: 'checks.revision' } },
    },
  ];
};

/** The binding revisions Archon 0.20 computed for `projectBindings` of `web` and `api`. */
const REVISIONS_BEFORE = {
  'web-intake': '2c328e8abd3992f961438f92c0345494a9bb73c92b9f2110dfadf1f0a9b4ead0',
  'web-settled': '85839f113c174c90b37048d4b53470fc67c7d3abfa55bbc34ee776f58f925dba',
  'api-intake': '6a1736bcec74102da5bde43f3c7ddf87cb708de15ce6b8256e3d0312e183cbc9',
  'api-settled': '219a3573a09a1b1ef91a97f5cd61e2a354aad7d47304e2aac2a0c62ecdf6d2c7',
};

async function writeOldFile(sources: object[]): Promise<void> {
  await writeFile(oldFile, JSON.stringify({ version: 1, sources }, null, 2));
}
const github = (bindings: object[]) => ({
  sourceInstanceId: 'github',
  module: 'archon:github',
  observe: { everySeconds: 60 },
  config: { version: 1, host: 'github.com', bindings },
});

/** Every owned file, by path, as text. */
async function owned(): Promise<Record<string, string>> {
  const { sources, bindings } = await readEventFiles();
  return Object.fromEntries(
    await Promise.all(
      [...sources, ...bindings].map(async ({ file }) => [file, await readFile(file, 'utf8')])
    )
  ) as Record<string, string>;
}

describe('event move', () => {
  test('carries every binding over with its id and the revision it had, and keeps who may label apart', async () => {
    await writeOldFile([github([...projectBindings('web'), ...projectBindings('api')])]);
    const { result } = await moveEventSources({ from: oldFile, dryRun: false });
    expect(result).toMatchObject({ kept: [], notes: [], faults: [] });

    const { bindings } = await readEventFiles();
    const revisions = bindings.map(({ entry }) => {
      if (entry === undefined) throw new Error('a moved binding does not read');
      const { binding, settings } = entry;
      const accepted = githubSourceBinding({ binding, ...(settings && { settings }) });
      if ('refused' in accepted) throw new Error(JSON.stringify(accepted.refused));
      const text = JSON.stringify(accepted.binding);
      return [entry.binding.bindingId, createHash('sha256').update(text).digest('hex')];
    });
    // What the plugin computed for the same file before bindings had files of their own.
    expect(Object.fromEntries(revisions)).toEqual(REVISIONS_BEFORE);
    const intake = bindings.find(({ entry }) => entry?.binding.bindingId === 'web-intake')?.entry;
    expect(intake?.settings).toEqual({ labellers: ['Wirasm', 'octo'] });
    expect(intake?.binding).toMatchObject({
      selector: { predicates: [{ field: 'label.name', equals: 'factory' }] },
    });
  });

  test('refuses two versions of one entry and writes neither', async () => {
    await writeOldFile([github([]), { ...github([]), observe: { everySeconds: 90 } }]);
    await expect(moveEventSources({ from: oldFile, dryRun: false })).rejects.toMatchObject({
      refusal: { code: 'files_differ', message: expect.stringContaining('source github') },
    });
    expect(await owned()).toEqual({});
  });

  test('carries ids that differ only in case to a file each', async () => {
    const [intake = {}] = projectBindings('web');
    const ids = ['web', 'Web', 'WEB'];
    await writeOldFile([github(ids.map(bindingId => ({ ...intake, bindingId })))]);
    await moveEventSources({ from: oldFile, dryRun: false });
    const { bindings } = await readEventFiles();
    expect(bindings.map(({ entry }) => entry?.binding.bindingId).sort()).toEqual(ids.sort());
  });

  test('a label already seen starts nothing after the move, and one added later starts once', async () => {
    const host = createSqlWorkflowHost();
    const { store } = host.deps;
    const user = await findOrCreateUserByPlatformIdentity('cli', 'operator');
    await writeOldFile([github(projectBindings('web', user.id))]);
    // What the watcher recorded before the move, by the ids it has always used.
    await store.acceptStartReceipt(
      seenMarkerAcceptance(
        'github',
        {
          deliveryId: 'observe:label-seen:web-intake:github.com/acme/web:factory',
          reason: 'label binding first observed',
        },
        new Date(Date.now() - 3_600_000).toISOString()
      )
    );
    await moveEventSources({ from: oldFile, dryRun: false });

    const refuse = async (): Promise<never> => {
      throw new Error('no such read expected');
    };
    const repo = { host: 'github.com', path: 'acme/web' };
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const labelled = new Map([[1, at(-120)]]);
    const observer = createItemWaitObserver({
      record: unrecorded,
      sources: createWebhookSourceHost(
        createEventSet({ host: 'wake', bundled: bundledSourcePlugins }),
        {
          acceptReceipt: input => store.acceptStartReceipt(input),
          isKnownUser: async id => id === user.id,
          hasDeliveryReceipt: (source, id) => store.hasStartReceiptForDelivery(source, id),
          getReceipt: id => store.getStartReceipt(id),
          bells: { ring: async () => undefined, recent: async () => [] },
        }
      ),
      store,
      forge: {
        ...{ commitChecks: refuse, branchChecks: refuse, prChecks: refuse, prReviews: refuse },
        issuesOpened: refuse,
        issuesWithLabel: async ({ label }) => ({
          ...{ repo, label },
          items: [...labelled.keys()].map(number => ({
            ref: { repo, number },
            kind: 'issue' as const,
            url: `https://github.com/acme/web/issues/${String(number)}`,
            state: 'open' as const,
          })),
        }),
        labelAdded: async ({ kind, number, label }) => ({
          subject: { kind, ref: { repo, number } },
          name: label,
          added: {
            id: `event-${String(number)}`,
            at: labelled.get(number) ?? '',
            actor: { host: 'github.com', id: '1', login: 'wirasm', type: 'user' },
          },
        }),
      },
    });
    const starts = async () =>
      (await store.listStartReceipts()).filter(({ outcome }) => outcome === 'matched').length;
    const [first] = await observer.pass(new Date());
    expect(first?.error).toBeUndefined();
    expect(first?.labels).toBe(1);
    expect(await starts()).toBe(0);
    labelled.set(2, at(1));
    await observer.pass(new Date(Date.now() + 60_000));
    await observer.pass(new Date(Date.now() + 120_000));
    expect(await starts()).toBe(1);
  });

  test('ends every way the install names the file, and leaves the rest of each as it was', async () => {
    await writeOldFile([github(projectBindings('web'))]);
    const envFile = join(home, '.env');
    await writeFile(
      envFile,
      `# keys\nTOKEN="a#b"\nexport ARCHON_WEBHOOK_SOURCES=${oldFile}\nOTHER='x y'\n`
    );
    await chmod(envFile, 0o640);
    process.env.ARCHON_WEBHOOK_SOURCES = oldFile;
    // This host's own scheduler, whose paths are this host's; its commands do nothing.
    const schedules = {
      launchAgentsDirectory: join(root, 'LaunchAgents'),
      systemdUserDirectory: join(root, 'systemd'),
      runCommand: async () => undefined,
    };
    // Task Scheduler counts in whole minutes, and 120 is no platform's default.
    const job = workflowWakeScheduleConfig(120);
    const [executable, ...rest] = job.programArguments;
    const programArguments = [executable, ...rest, '--sources', oldFile] as const;
    await installNativeSchedule({ ...job, programArguments }, schedules);

    const before = { env: await readFile(envFile, 'utf8'), old: await readFile(oldFile, 'utf8') };
    const planned = await moveEventSources({ dryRun: true }, schedules);
    expect(planned.result).toMatchObject({
      dryRun: true,
      added: ['source github', 'binding web-intake', 'binding web-settled'],
      ...{ wakeJob: true, envFile },
    });
    expect(await owned()).toEqual({});
    expect({ env: await readFile(envFile, 'utf8'), old: await readFile(oldFile, 'utf8') }).toEqual(
      before
    );

    await moveEventSources({ dryRun: false }, schedules);
    expect(await readFile(envFile, 'utf8')).toBe(`# keys\nTOKEN="a#b"\nOTHER='x y'\n`);
    if (process.platform !== 'win32') expect(statSync(envFile).mode & 0o777).toBe(0o640);
    expect(existsSync(oldFile)).toBe(false);
    expect(await readFile(`${oldFile}.moved`, 'utf8')).toBe(before.old);
    const installed = await inspectInstalledSchedule(workflowWakeScheduleTarget(), schedules);
    expect(installed?.job?.programArguments).toEqual([...job.programArguments]);
    expect(installed?.status.intervalSeconds).toBe(120);
  });

  test('run again it changes nothing, and does not bring back a binding removed since', async () => {
    await writeOldFile([github(projectBindings('web'))]);
    process.env.ARCHON_WEBHOOK_SOURCES = oldFile;
    await moveEventSources({ dryRun: false });
    const { bindings } = await readEventFiles();
    const settled = bindings.find(({ entry }) => entry?.binding.bindingId === 'web-settled');
    await removeEventFile(settled?.file ?? '');
    const before = await owned();
    const { result, text } = await moveEventSources({ dryRun: false });
    expect(result).toMatchObject({ moved: [], added: [] });
    expect(text).toContain('was moved before');
    expect(await owned()).toEqual(before);
  });

  test('finishes one that stopped partway, keeping an owned file that differs and saying so', async () => {
    const [intake = {}, settled = {}] = projectBindings('web');
    await writeOldFile([github([intake])]);
    await moveEventSources({ from: oldFile, dryRun: false });
    const before = await owned();
    await writeOldFile([github([{ ...intake, resource: 'changed' }, settled])]);
    const { result } = await moveEventSources({ from: oldFile, dryRun: false });
    expect(result).toMatchObject({
      added: ['binding web-settled'],
      kept: ['source github', 'binding web-intake'],
      notes: [expect.stringContaining('binding web-intake is already owned and differs')],
    });
    expect(await owned()).toMatchObject(before);
  });

  test('carries a binding that does not load, naming it, and a source whose plugin cannot split its config', async () => {
    const plugin = join(root, 'plugin.ts');
    await writeFile(plugin, 'export default () => ({ receive: async () => ({}) });\n');
    const [intake = {}] = projectBindings('web');
    await writeOldFile([
      github([intake, { bindingId: 'broken', selector: 'label' }]),
      { sourceInstanceId: 'own', module: plugin, config: { bindings: [{ bindingId: 'inside' }] } },
    ]);
    const { result, text } = await moveEventSources({ from: oldFile, dryRun: false });
    expect(result).toMatchObject({
      faults: [{ reason: expect.stringContaining('binding.selector') }],
      notes: [expect.stringContaining('exports no splitConfig')],
    });
    expect(text).toContain('does not load:');
    const { sources, bindings } = await readEventFiles();
    expect(bindings.map(({ entry }) => entry?.binding.bindingId).sort()).toEqual([
      'broken',
      'web-intake',
    ]);
    const own = sources.find(({ entry }) => entry?.sourceInstanceId === 'own')?.entry;
    expect(own?.config).toEqual({ bindings: [{ bindingId: 'inside' }] });
  });

  test('refuses a file it cannot read whole, and one that is gone, changing nothing', async () => {
    await writeOldFile([{ ...github([]), unknown: true }]);
    await expect(moveEventSources({ from: oldFile, dryRun: false })).rejects.toThrow('unknown');
    expect(existsSync(oldFile)).toBe(true);
    await expect(
      moveEventSources({ from: join(root, 'gone.json'), dryRun: false })
    ).rejects.toThrow('it is not there');
    expect(await readdir(home)).toEqual([]);
  });
});

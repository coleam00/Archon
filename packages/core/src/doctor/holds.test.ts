import { describe, expect, it, spyOn } from 'bun:test';
import {
  runHoldReason,
  type Hold,
  type HoldAllow,
  type HoldRead,
} from '@archon/workflows/schemas/hold';
import { doctorCommand } from './doctor';
import type { CheckResult } from './doctor-check';
import { checkHolds } from './doctor-holds';

const setAt = '2026-12-01T10:00:00.000Z';
const project = { id: 'p-1', name: 'sasha' };

const installHold: Hold = {
  id: 'install',
  target: { scope: 'install' },
  setBy: 'ops-agent',
  setAt,
  reason: 'maintenance',
  setId: 'set-1',
  until: null,
};
const projectHold: Hold = {
  ...installHold,
  id: 'hold-2',
  target: { scope: 'project', projectKey: 'github.com/acme/sasha', project },
  setId: 'set-2',
};
const runHold: Hold = {
  ...installHold,
  id: 'hold-3',
  target: { scope: 'run', runId: 'run-9' },
  setBy: 'archon',
  reason: runHoldReason('run-9', '/work/tree', ['pid 4242 (sleep)']),
  setId: 'set-3',
};

function itemHold(key: string, answer?: HoldRead['answer']): Hold {
  const item = (itemKey: string) => ({
    id: `id-${itemKey}`,
    projectKey: 'github.com/acme/sasha',
    key: itemKey,
  });
  return {
    ...installHold,
    id: `hold-${key}`,
    target: { scope: 'item', item: item(key), project },
    setId: `set-${key}`,
    until:
      answer === undefined
        ? null
        : { kind: 'item_landed', item: item('issue-99'), read: { answer, why: 'why', at: setAt } },
  };
}

function check(...holds: Hold[]): Promise<CheckResult[]> {
  return checkHolds(async () => ({ holds, allows: [] }));
}

function checkWithAllows(allows: HoldAllow[], ...holds: Hold[]): Promise<CheckResult[]> {
  return checkHolds(async () => ({ holds, allows }));
}

function allowThrough(excepts: Hold, target: HoldAllow['target']): HoldAllow {
  return { target, setBy: 'ops-agent', setAt, reason: null, excepts };
}

const projectAllow = allowThrough(installHold, {
  scope: 'project',
  projectKey: 'github.com/acme/sasha',
  project,
});

describe('checkHolds', () => {
  it('names an install hold, who set it, when and why, and the command that withdraws it', async () => {
    expect(await check(installHold)).toEqual([
      {
        label: 'Holds',
        status: 'warn',
        message:
          `the hold on the install (set by ops-agent at ${setAt}: maintenance) keeps new runs from starting. ` +
          'Withdraw only this hold with: archon hold withdraw --install --set-id set-1',
      },
    ]);
  });

  it('names a project hold when the install is not held', async () => {
    const [result, ...rest] = await check(projectHold);
    expect(rest).toEqual([]);
    expect(result.status).toBe('warn');
    expect(result.message).toContain('the hold on project sasha (set by ops-agent');
    expect(result.message).toContain('archon hold withdraw --project p-1 --set-id set-2');
  });

  it('names the project allowed through an install hold, and says the hold still keeps the rest', async () => {
    expect(await checkWithAllows([projectAllow], installHold)).toEqual([
      {
        label: 'Holds',
        status: 'warn',
        message:
          `the hold on the install (set by ops-agent at ${setAt}: maintenance) keeps new runs from starting except project sasha (allowed through it). ` +
          'Withdraw only this hold with: archon hold withdraw --install --set-id set-1',
      },
    ]);
  });

  it('shows an allow on one item through a project hold as the exception for that item only', async () => {
    const item = { id: 'id-issue-1', projectKey: 'github.com/acme/sasha', key: 'issue-1' };
    const itemAllow = allowThrough(projectHold, { scope: 'item', item, project });
    const [result, ...rest] = await checkWithAllows([itemAllow], projectHold);
    expect(rest).toEqual([]);
    expect(result.message).toBe(
      `the hold on project sasha (set by ops-agent at ${setAt}: maintenance) keeps new runs from starting except item issue-1 in project sasha (allowed through it). ` +
        'Withdraw only this hold with: archon hold withdraw --project p-1 --set-id set-2'
    );
  });

  it('leaves another hold untouched by an allow that excepts a different hold', async () => {
    const [result] = await checkWithAllows([projectAllow], projectHold);
    expect(result.message).toBe(
      `the hold on project sasha (set by ops-agent at ${setAt}: maintenance) keeps new runs from starting. ` +
        'Withdraw only this hold with: archon hold withdraw --project p-1 --set-id set-2'
    );
  });

  it('names a run hold and says to stop its processes before withdrawing it', async () => {
    const [result, ...rest] = await check(runHold);
    expect(rest).toEqual([]);
    expect(result.status).toBe('warn');
    expect(result.message).toContain('the hold on run run-9 (set by archon');
    expect(result.message).toContain('pid 4242 (sleep)');
    expect(result.message).toEndWith(
      'Once the processes it names are stopped, withdraw only this hold with: archon hold withdraw --run run-9 --set-id set-3'
    );
    expect(result.message).not.toContain('keeps new runs from starting');
  });

  it('counts item holds in one row after the named holds, without the conditions that are met', async () => {
    const results = await check(
      itemHold('issue-1'),
      itemHold('issue-2', 'not_yet'),
      runHold,
      itemHold('issue-3', 'cannot'),
      itemHold('issue-4', 'met'),
      projectHold,
      installHold
    );
    expect(results.map(result => result.message.slice(0, 22))).toEqual([
      'the hold on the instal',
      'the hold on project sa',
      'the hold on run run-9 ',
      '3 hold(s) on single it',
    ]);
    expect(results[3]).toEqual({
      label: 'Holds',
      status: 'warn',
      message:
        '3 hold(s) on single items keep work on them from starting. List them with: archon hold list',
    });
  });

  it('passes with no hold, and with only a condition that is met', async () => {
    const pass: CheckResult[] = [
      { label: 'Holds', status: 'pass', message: 'none keeps work from starting' },
    ];
    expect(await check()).toEqual(pass);
    expect(await check(itemHold('issue-4', 'met'))).toEqual(pass);
  });

  it('fails and says why when the holds cannot be read', async () => {
    const results = await checkHolds(async () => {
      throw new Error('no such table: remote_agent_holds');
    });
    expect(results).toEqual([
      {
        label: 'Holds',
        status: 'fail',
        message:
          'could not read the holds, so new runs may be held: no such table: remote_agent_holds',
      },
    ]);
  });

  it('leaves doctor at exit 0 on a held install without saying that all checks passed', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await doctorCommand({ checks: { holds: () => check(installHold) } })).toBe(0);
      const output = log.mock.calls.flat().join('\n');
      expect(output).toContain('! Holds: the hold on the install');
      expect(output).not.toContain('All checks passed.');
    } finally {
      log.mockRestore();
    }
  });
});

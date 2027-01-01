import { describe, expect, it } from 'bun:test';
import {
  type ApplyPlan,
  type DesiredFile,
  type PackFile,
  planApply,
  type RegisteredFile,
  removals,
  withEdits,
} from './pack-apply-plan';
import { editedFormerRefusals } from './pack-apply-former';
import { eventBindingId, generatedDigest, generatedPart } from './pack-generated';

const scope = { key: 'fixture', repository: 'git.example.com/acme/widgets' };
const own = (binding: string, version?: string) => ({
  ...scope,
  binding,
  ...(version === undefined ? {} : { version }),
});

function desired(name: string, document: Record<string, unknown>): DesiredFile {
  const kind = eventBindingId(document) === undefined ? 'trigger' : 'event';
  return { name, file: `/out/${name}`, kind, document };
}

function read(name: string, value: unknown): PackFile {
  const pack = (value as { pack?: PackFile['pack'] } | undefined)?.pack;
  const kind = eventBindingId(value) === undefined ? 'trigger' : 'event';
  return { name, file: `/triggers/${name}`, value, part: generatedPart(value, kind), pack };
}
/** A file in `--out`, where one without a digest counts as the pack's. */
const registered = (name: string, value: unknown): RegisteredFile => ({
  ...read(name, value),
  edited: false,
});

describe('planApply', () => {
  it('leaves a file whose only difference is the pack version, and replaces one whose binding changed', () => {
    const plan = planApply(
      [
        desired('a.json', { on: 1, pack: own('a', 'new') }),
        desired('b.json', { on: 2, pack: own('b', 'new') }),
      ],
      [
        registered('a.json', { pack: own('a', 'old'), on: 1 }),
        registered('b.json', { on: 1, pack: own('b', 'old') }),
      ],
      scope,
      false
    );
    expect(plan.unchanged.map(item => item.name)).toEqual(['a.json']);
    expect(plan.replace.map(item => item.name)).toEqual(['b.json']);
  });

  it("removes and replaces its own files even when they no longer validate, and never another pack's or a hand-written one", () => {
    const plan = planApply(
      [desired('kept.json', { on: 1, pack: own('kept') })],
      [
        registered('kept.json', { pack: own('kept'), on: 'broken' }),
        registered('dropped.json', { pack: own('dropped'), binding: 'not valid' }),
        registered('other-repo.json', { pack: { ...own('x'), repository: 'elsewhere' } }),
        registered('hand.json', { on: 1 }),
        registered('not-json.json', undefined),
      ],
      scope,
      false
    );
    expect(plan.replace.map(item => item.name)).toEqual(['kept.json']);
    expect(plan.remove.map(file => file.name)).toEqual(['dropped.json']);
    expect(plan.refused).toEqual([]);
  });

  it("refuses another pack's file at a path it writes, even with --force", () => {
    const plan = planApply(
      [desired('a.json', { pack: own('a') })],
      [registered('a.json', { pack: { ...own('a'), key: 'other' } })],
      scope,
      true
    );
    expect(plan.refused).toEqual([
      expect.stringContaining("belongs to pack 'other' for git.example.com/acme/widgets"),
    ]);
  });

  describe('an event file in the format before pack', () => {
    const binding = {
      bindingId: 'opened',
      match: { kind: 'issue.lifecycle', actions: ['opened'] },
      launch: { workflow: 'w', inputs: { stage: 'plan' } },
    };
    const envelope = { version: 1, pack: own('opened'), binding };
    // The same name on both sides: only the content decides.
    const run = (value: unknown, force: boolean) =>
      planApply([desired('e.json', envelope)], [registered('e.json', value)], scope, force);

    it("is rewritten without --force when its binding equals the pack's, whatever the key order", () => {
      const reordered = {
        launch: { inputs: { stage: 'plan' }, workflow: 'w' },
        match: { actions: ['opened'], kind: 'issue.lifecycle' },
        bindingId: 'opened',
      };
      for (const force of [false, true]) {
        const plan = run(reordered, force);
        expect(plan.rewrite.map(item => item.name)).toEqual(['e.json']);
        expect(plan.takeOver).toEqual([]);
        expect(plan.refused).toEqual([]);
      }
    });

    it('is refused when a field differs, naming the field, and taken over only with --force', () => {
      const edited = { ...binding, launch: { ...binding.launch, inputs: { stage: 'build' } } };
      const refused = run(edited, false);
      expect(refused.rewrite).toEqual([]);
      expect(refused.refused).toEqual([
        expect.stringContaining(
          'differs from the binding the pack writes there in launch.inputs.stage.'
        ),
      ]);
      const forced = run(edited, true);
      expect(forced.takeOver.map(item => item.name)).toEqual(['e.json']);
      expect(forced.refused).toEqual([]);
    });
  });

  describe('a trigger file in the format before pack', () => {
    const launch = { workflowName: 'build', inputs: {} };
    const triggers: [string, Record<string, unknown>][] = [
      ['run-ended', { on: { runEnded: { workflowName: 'plan', inputs: { issue: 'a' } } } }],
      ['asks-settled', { on: { asksSettled: { workflowName: 'ask', settled: 'answered' } } }],
      ['timer', { schedule: { intervalSeconds: 600, runAtLoad: false } }],
    ];
    const run = (old: Record<string, unknown>, now: Record<string, unknown>, force: boolean) => {
      const config = { version: 1, sourceInstanceId: 'archon', binding: { launch } };
      return planApply(
        [desired('t.json', { ...config, ...now, pack: own('t') })],
        [registered('t.json', { ...config, ...old })],
        scope,
        force
      );
    };

    it.each(triggers)("%s: is rewritten without --force when it equals the pack's", (_, on) => {
      for (const force of [false, true]) {
        const plan = run(on, on, force);
        expect(plan.rewrite.map(item => item.name)).toEqual(['t.json']);
        expect(plan.takeOver).toEqual([]);
        expect(plan.refused).toEqual([]);
      }
    });

    it('is refused when it differs, naming the fields, and taken over only with --force', () => {
      const edited = { on: { runEnded: { workflowName: 'plan', inputs: { plan: 'b' } } } };
      const refused = run(edited, triggers[0][1], false);
      expect(refused.rewrite).toEqual([]);
      expect(refused.refused).toEqual([
        expect.stringContaining('in on.runEnded.inputs.issue, on.runEnded.inputs.plan.'),
      ]);
      const forced = run(edited, triggers[0][1], true);
      expect(forced.takeOver.map(item => item.name)).toEqual(['t.json']);
      expect(forced.refused).toEqual([]);
    });
  });

  describe('a file someone may have edited', () => {
    const names = (plan: ApplyPlan) =>
      Object.fromEntries(
        Object.entries(plan).flatMap(([action, files]) =>
          files.length === 0
            ? []
            : [
                [
                  action,
                  (files as { name?: string; present?: { name: string } }[]).map(
                    file => file.name ?? file.present?.name
                  ),
                ],
              ]
        )
      );
    /** A file as the pack wrote it with `on`, and as it is now. */
    const recorded = (name: string, wrote: number, now = wrote) =>
      read(name, { on: now, pack: { ...own(name), digest: generatedDigest({ on: wrote }) } });
    const next = (name: string, on: number) =>
      desired(name, { on, pack: { ...own(name), digest: generatedDigest({ on }) } });

    it('keeps one whose generated part is not what the pack recorded, also with --force, and does the rest', () => {
      const files = [
        recorded('same', 1),
        recorded('changed', 1),
        recorded('edited', 1, 9),
        recorded('edited-alike', 1, 2),
        recorded('dropped', 1),
        recorded('edited-dropped', 1, 9),
      ];
      for (const force of [false, true])
        expect(
          names(
            planApply(
              [next('same', 1), ...['changed', 'edited', 'edited-alike'].map(n => next(n, 2))],
              withEdits(files),
              scope,
              force
            )
          )
        ).toEqual({
          unchanged: ['same'],
          replace: ['changed'],
          edited: ['edited', 'edited-dropped'],
          // The edit is what the pack writes now, so only the record changes.
          rewrite: ['edited-alike'],
          remove: ['dropped'],
        });
    });

    it('tells an edit in a file without a digest from its --out copy, and takes no copy for an edit', () => {
      const old = (name: string, on: number) => read(name, { on, pack: own(name) });
      const copies = new Map([
        ['changed', old('changed', 1)],
        ['edited', old('edited', 1)],
      ]);
      const files = [old('changed', 1), old('edited', 9), old('no-copy', 1)];
      expect(
        names(
          planApply(
            files.map(({ name }) => next(name, 2)),
            withEdits(files, ({ name }) => copies.get(name)),
            scope,
            false
          )
        )
      ).toEqual({ replace: ['changed'], edited: ['edited', 'no-copy'] });
    });
  });

  it('writes the new file beside an edited one from before a rename, and refuses that one where it is active', () => {
    const old = { ...read('old.json', { on: 9, pack: own('a') }), former: 'old.json' };
    const plan = planApply(
      [desired('new.json', { on: 1, pack: own('a') })],
      [{ ...old, name: 'new.json', edited: true }],
      scope,
      true
    );
    expect(plan.add.map(item => item.name)).toEqual(['new.json']);
    expect(removals(plan)).toEqual([]);
    const command = () => 'archon trigger remove old';
    expect(editedFormerRefusals(plan, [], command, command)).toHaveLength(1);
  });
});

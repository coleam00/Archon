import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

interface PluginRef {
  repo: { host: string; path: string };
  number: number;
}

const args = process.argv.slice(2);
export {};
const modeAt = args.indexOf('--mode');
const mode = modeAt >= 0 ? args[modeAt + 1] : 'ok';
const command = args.find(value => value === 'metadata' || value === 'op');

const OPS = [
  'resolve',
  'checks.state',
  'workitem.view',
  'workitem.create',
  'workitem.labels.set',
  'workitem.label.add',
  'workitem.comment.upsert',
  'workitem.close',
  'workitem.label.remove',
  'workitem.list',
  'repo.labels.list',
  'repo.label.ensure',
  'pr.view',
  'pr.create',
  'pr.edit',
  'pr.ready',
  'pr.draft',
  'pr.close',
  'pr.push',
  'comment.upsert',
  'pr.merge',
  'checks.rerun',
  'pr.reviews',
  'pr.threads',
  'pr.thread.reply',
  'pr.thread.resolve',
  'pr.review.submit',
  'workitem.edit-body',
  'workitem.comments',
  'checks.commit',
  'pr.merge-state',
  'pr.files',
  'repo.file',
] as const;

if (command === 'metadata') {
  process.stdout.write(
    JSON.stringify({
      protocol: 1,
      name: 'mutator',
      version: '1.0.0',
      forge: 'test',
      hosts: ['forge.example'],
      capabilities:
        mode === 'no-field-capabilities'
          ? OPS
          : [...OPS, 'pr.view:any-state', 'pr.view:any-head-repo', 'checks.commit:since'],
      mutationConditions: mode === 'no-conditions' ? undefined : { 'pr.merge': ['head'] },
      token_env: [],
    })
  );
  process.exit(0);
}

if (mode === 'hang') setInterval(Date.now, 1_000);
else {
  const input = (await Bun.stdin.json()) as {
    operationId: string;
    op: string;
    ref?: PluginRef;
    subject?: { kind: 'issue' | 'pr'; ref: PluginRef };
    label?: string;
    reason?: string;
    thread?: string;
    selector?: { kind: string; ref?: PluginRef };
    repo?: PluginRef['repo'];
    headRepo?: PluginRef['repo'];
    head?: string;
    headRevision?: string;
    base?: string;
    draft?: boolean;
    body?: string;
    marker?: string;
    title?: string;
    commit?: string;
    key?: string;
    summary?: string;
    comments?: { path: string; line: number }[];
    labels?: string[];
    name?: string;
    color?: string;
    description?: string;
    method?: 'merge' | 'squash';
    conditions?: { head?: string };
    revision?: string;
    path?: string;
    at?:
      | { kind: 'revision'; revision: string }
      | { kind: 'default_branch' }
      | { kind: 'branch'; name: string };
    units?: {
      unit: { kind: string; id: string; name: string };
      rerun: { id: string; attempt: number } | null;
    }[];
  };
  const ref = input.ref ??
    input.subject?.ref ??
    input.selector?.ref ?? { repo: { host: 'forge.example', path: 'a/b' }, number: 1 };
  const repo = input.repo ?? ref.repo;
  // A create answers with the pull request the request asked for; every other
  // op answers with the one it named.
  const pr = {
    schemaVersion: 1,
    repo,
    number: ref.number,
    url: `https://forge.example/${repo.path}/pull/${String(ref.number)}`,
    head: input.head ?? 'feature',
    base: input.base ?? 'dev',
    is_draft: input.op === 'pr.create' ? (input.draft ?? false) : input.op === 'pr.draft',
    state: mode === 'not-open' ? 'closed' : 'open',
    head_repo: input.headRepo ?? repo,
    head_revision: input.headRevision ?? 'headsha',
    base_revision: 'basesha',
    maintainer_can_modify: null,
  };
  const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
  // `normalizing`: the forge rewrites Markdown on write, trimming trailing spaces from each
  // line, and every receipt reports the digest of the body it stored.
  const stored =
    mode === 'normalizing' ? (input.body ?? '').replace(/[ \t]+$/gm, '') : (input.body ?? '');
  const textDigests = { titleDigest: digest(input.title ?? ''), bodyDigest: digest(stored) };
  const comment = {
    ref,
    id: '900',
    url: `https://forge.example/${repo.path}/pull/${String(ref.number)}#comment-900`,
    bodyDigest: digest(stored),
  };
  // A plugin released before the upsert receipt carried its marker answers without it.
  const marked = mode === 'older-plugin' ? {} : { markerDigest: digest(input.marker ?? '') };

  // A plugin released before review-thread creation times answers without them.
  const created = (createdAt: string, commit: string | null) =>
    mode === 'older-plugin' ? {} : { createdAt, commit };

  const answer = (target: unknown, value: object): unknown => ({
    operationId: input.operationId,
    ok: true,
    result: {
      op: input.op,
      value: { target, outcome: 'applied', changed: mode !== 'unchanged', ...value },
    },
  });

  const subject = {
    ref,
    kind: input.subject?.kind ?? 'issue',
    url: `https://forge.example/${repo.path}/issues/${String(ref.number)}`,
    state: 'open',
  };
  const listed = (items: unknown[]): unknown => ({
    operationId: input.operationId,
    ok: true,
    result: { op: input.op, value: { repo, label: input.label, items } },
  });

  const read = (value: object): unknown => ({
    operationId: input.operationId,
    ok: true,
    result: { op: input.op, value },
  });
  const mergeState = (number: number): unknown =>
    read({
      ref: { ...ref, number },
      head_revision: 'headsha',
      // `old-shape` answers with the fields merge state had before it was base-relative.
      ...(mode === 'old-shape'
        ? { default_branch: 'dev', default_revision: 'devsha' }
        : { base_branch: 'dev', base_revision: 'devsha' }),
      behind: 2,
      mergeable: 'clean',
      merge_commit: null,
    });
  const noChecks = {
    state: 'none',
    counts: { total: 0, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 },
  };
  /**
   * The checks at the commit `input.at` names. `mismatch` answers about another commit or
   * branch; `no-required` answers a named branch without its required set.
   */
  const commitChecks = (): unknown => {
    const at = input.at;
    const branch =
      at?.kind === 'branch'
        ? { branch: mode === 'mismatch' ? 'another-branch' : at.name }
        : { branch: at?.kind === 'default_branch' ? 'dev' : null };
    return read({
      repo,
      ...branch,
      revision:
        mode === 'mismatch' ? 'another-revision' : at?.kind === 'revision' ? at.revision : 'devsha',
      units: [],
      summary: noChecks,
      ...(at?.kind === 'branch' && mode !== 'no-required'
        ? { required: { units: [], summary: noChecks }, requiredUnknownReason: null }
        : {}),
    });
  };

  /** An applied answer that does not answer the request it was sent. */
  const mismatched = (): unknown => {
    if (input.op === 'workitem.label.add') return answer(ref, { workitem: subject, labels: [] });
    if (input.op === 'workitem.label.remove')
      return answer(ref, { workitem: subject, labels: [input.name] });
    if (input.op === 'workitem.list') return listed([{ ...subject, state: 'closed' }]);
    if (input.op === 'pr.merge')
      return answer(ref, {
        ...mergeValue(),
        pr: { ...pr, state: 'merged', head_revision: 'wrong' },
      });
    if (input.op === 'checks.rerun')
      return answer(ref, { ref, revision: input.revision, units: input.units });
    if (input.op === 'pr.create')
      return answer(repo, { pr: { ...pr, head_revision: 'another-revision' } });
    if (input.op === 'pr.ready' || input.op === 'pr.draft')
      return answer(ref, { pr: { ...pr, is_draft: !pr.is_draft } });
    if (input.op === 'pr.close') return answer(ref, { pr });
    // The comment on the right item, but not the request's marked one.
    if (input.op === 'comment.upsert')
      return answer(ref, { comment, markerDigest: digest('another marker') });
    if (input.op === 'workitem.comment.upsert')
      return answer(ref, { workitem: subject, comment, markerDigest: digest('another marker') });
    if (input.op === 'workitem.close')
      return answer(ref, { workitem: { ...subject, state: 'closed' }, reason: 'not_planned' });
    if (input.op === 'pr.thread.reply') return answer(ref, { thread: 'another-thread', comment });
    if (input.op === 'pr.thread.resolve')
      return answer(ref, { thread: 'another-thread', resolved: true });
    if (input.op === 'workitem.edit-body')
      return answer(ref, {
        workitem: { ...subject, ref: { ...ref, number: ref.number + 1 }, kind: 'issue' },
        bodyDigest: digest(stored),
      });
    return answer(ref, { pr: { ...pr, number: ref.number + 1 }, ...textDigests });
  };

  const mergeValue = (): Record<string, unknown> => ({
    pr: { ...pr, state: 'merged', head_revision: input.conditions?.head },
    method: mode === 'wrong-method' ? 'merge' : input.method,
    conditions: mode === 'wrong-condition' ? { head: 'wrong' } : input.conditions,
    enforcedConditions: mode === 'unenforced' ? [] : ['head'],
    landed: { commit: 'landed', tree: 'tree', parents: ['base', 'head'] },
  });
  const editReply = (): unknown => answer(ref, { pr, ...textDigests });
  const readHandlers = {
    'checks.commit': commitChecks,
    'pr.merge-state': () => mergeState(mode === 'mismatch' ? ref.number + 1 : ref.number),
    'pr.files': () =>
      read({
        ref,
        head_revision: 'headsha',
        files: [
          {
            path: 'src/a.test.ts',
            previous_path: null,
            status: 'added',
            patch: 'private patch',
          },
          { path: 'logo.png', previous_path: null, status: 'modified', patch: null },
        ],
      }),
    'repo.file': () =>
      read({
        repo,
        path: input.path,
        revision: mode === 'mismatch' ? 'another-revision' : input.revision,
        text: 'private file text',
      }),
    'workitem.comments': () =>
      read({
        workitem: subject,
        comments: [
          {
            id: '7',
            author: { host: 'forge.example', id: '1', login: 'maintainer' },
            url: `${subject.url}#issuecomment-7`,
            body: 'private conversation comment',
          },
        ],
      }),
  };
  const replies = {
    ...readHandlers,
    'workitem.create': () => {
      const recovery = mode === 'recovery' || mode === 'recovery-unlabelled';
      return answer(repo, {
        changed: !recovery,
        workitem: {
          ref: { repo, number: ref.number },
          kind: 'issue',
          url: `https://forge.example/${repo.path}/issues/${String(ref.number)}`,
          state: recovery ? 'closed' : 'open',
        },
        // The item as read back: the requested labels plus one another writer added, all of
        // them dropped, or only the first.
        ...(input.labels && mode !== 'drop-labels' && mode !== 'recovery-unlabelled'
          ? {
              labels:
                mode === 'first-label' ? input.labels.slice(0, 1) : [...input.labels, 'triaged'],
            }
          : {}),
        markerDigest: digest(input.marker ?? ''),
        titleDigest: digest(recovery ? 'edited' : (input.title ?? '')),
        bodyDigest: digest(recovery ? 'edited' : stored),
      });
    },
    'workitem.labels.set': () =>
      answer(ref, {
        workitem: {
          ref,
          kind: 'issue',
          url: `https://forge.example/${repo.path}/issues/${String(ref.number)}`,
          state: 'open',
        },
        labels: input.labels,
      }),
    'workitem.label.add': () => answer(ref, { workitem: subject, labels: ['other', input.name] }),
    'workitem.label.remove': () => answer(ref, { workitem: subject, labels: ['other'] }),
    'workitem.list': () =>
      listed([subject, { ...subject, ref: { ...ref, number: ref.number + 1 }, kind: 'pr' }]),
    'repo.label.ensure': () =>
      answer(repo, {
        label: {
          name: input.name,
          color: input.color,
          descriptionDigest: digest(input.description ?? ''),
        },
      }),
    'repo.labels.list': () => ({
      operationId: input.operationId,
      ok: true,
      result: { op: input.op, value: { repo, labels: [{ name: 'a' }] } },
    }),
    'pr.merge': () => answer(ref, mergeValue()),
    'checks.rerun': () =>
      answer(ref, {
        ref,
        revision: input.revision,
        units: (mode === 'subset' ? input.units?.slice(0, 1) : input.units)?.map(selected => ({
          ...selected,
          rerun: selected.rerun ? { ...selected.rerun, attempt: selected.rerun.attempt + 1 } : null,
        })),
      }),
    'pr.reviews': () => ({
      operationId: input.operationId,
      ok: true,
      result: {
        op: input.op,
        value: {
          ref,
          items: [
            {
              kind: 'review_comment',
              id: '1',
              author: null,
              commit: 'head',
              state: null,
              createdAt: null,
              url: pr.url,
              body: 'private review body',
            },
          ],
        },
      },
    }),
    'pr.create': () => answer(repo, { pr }),
    'pr.ready': () => answer(ref, { pr }),
    'pr.draft': () => answer(ref, { pr }),
    'pr.push': () => answer(ref, { pr: { ...pr, head_revision: input.commit } }),
    'pr.close': () => answer(ref, { pr: { ...pr, state: 'closed' } }),
    'comment.upsert': () => answer(ref, { comment, ...marked }),
    'workitem.comment.upsert': () => answer(ref, { workitem: subject, comment, ...marked }),
    'workitem.close': () =>
      answer(ref, { workitem: { ...subject, state: 'closed' }, reason: input.reason }),
    'pr.threads': () => ({
      operationId: input.operationId,
      ok: true,
      result: {
        op: input.op,
        value: {
          ref,
          threads: [
            {
              id: 'thread-1',
              ...created('2026-11-11T09:00:00Z', 'a'.repeat(40)),
              resolved: false,
              outdated: false,
              path: 'src/a.ts',
              line: 3,
              comments: [
                {
                  id: 'c1',
                  author: null,
                  ...created('2026-11-11T09:00:00Z', 'a'.repeat(40)),
                  body: 'private thread body',
                  url: pr.url,
                },
                {
                  id: 'c2',
                  author: null,
                  ...created('2026-11-11T13:00:00+02:00', null),
                  body: 'a later reply',
                  url: pr.url,
                },
              ],
            },
          ],
        },
      },
    }),
    'pr.thread.reply': () => answer(ref, { thread: input.thread, comment }),
    'pr.thread.resolve': () => answer(ref, { thread: input.thread, resolved: true }),
    'pr.review.submit': () =>
      answer(ref, {
        review: {
          ref,
          id: '901',
          url: `${pr.url}#review-901`,
          commit: input.commit,
          key: input.key,
          bodyDigest: digest(input.summary ?? ''),
        },
        comments: input.comments?.map(({ path, line }) => ({ path, line, placed: 'inline' })),
      }),
    'workitem.edit-body': () =>
      answer(ref, {
        workitem: { ...subject, kind: 'issue' },
        bodyDigest: digest(stored),
      }),
    'pr.edit': editReply,
    resolve: editReply,
    'checks.state': editReply,
    'workitem.view': editReply,
    'pr.view': editReply,
  } satisfies Record<(typeof OPS)[number], () => unknown>;
  const readReplies: Record<string, () => unknown> = readHandlers;
  const appliedReplies: Record<string, () => unknown> = replies;
  const applied = (): unknown =>
    Object.hasOwn(appliedReplies, input.op) ? appliedReplies[input.op]() : editReply();

  // `temporary`: each call adds its request as a JSON line to `--calls`; the first `--fail`
  // of them fail with `--kind`, a write with `--outcome` (default `outcome_unknown`), and
  // `--retry-at` when given. `--message` replaces the error message. `--reset-in <ms>`
  // instead holds a limit from the first call: that call fixes the reset `ms` later, in
  // `<calls>.reset`, and every call until it is refused with it as `retryAt`. Each call's
  // arrival time, in epoch ms, is a line of `<calls>.at`.
  const callsFile = args[args.indexOf('--calls') + 1];
  const option = (name: string): string | undefined =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const resetIn = option('--reset-in');
  const resetFile = `${callsFile}.reset`;
  if (mode === 'temporary' && resetIn !== undefined) {
    appendFileSync(`${callsFile}.at`, `${String(Date.now())}\n`);
    if (!existsSync(resetFile))
      writeFileSync(resetFile, new Date(Date.now() + Number(resetIn)).toISOString());
  }
  const retryAt = resetIn === undefined ? option('--retry-at') : readFileSync(resetFile, 'utf8');
  if (mode === 'temporary') appendFileSync(callsFile, `${JSON.stringify(input)}\n`);
  if (
    mode === 'temporary' &&
    (readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).length <=
      Number(args[args.indexOf('--fail') + 1]) ||
      (resetIn !== undefined && Date.now() < Date.parse(retryAt ?? '')))
  ) {
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: false,
        error: {
          kind: args[args.indexOf('--kind') + 1],
          message: option('--message') ?? 'the forge is down',
          ...(retryAt ? { retryAt } : {}),
        },
        ...(input.op === 'pr.view'
          ? {}
          : {
              mutation: {
                op: input.op,
                target: ref,
                outcome: option('--outcome') ?? 'outcome_unknown',
                ...(input.op === 'pr.merge'
                  ? { merge: { method: input.method, conditions: input.conditions } }
                  : {}),
                ...(option('--outcome') === 'verification_failed'
                  ? { leaveBehind: 'a merge that may have landed' }
                  : {}),
              },
            }),
      })
    );
    process.exit(1);
  } else if (
    mode === 'view-content' ||
    mode === 'closed' ||
    (mode === 'temporary' && input.op === 'pr.view')
  ) {
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: true,
        result: {
          op: 'pr.view',
          value: {
            pr: mode === 'closed' ? { ...pr, state: 'closed' } : pr,
            title: 'A secret title',
            body: 'A secret body',
          },
        },
      })
    );
  } else if (mode === 'wrong-kind') {
    process.stdout.write(
      JSON.stringify(
        answer(ref, {
          workitem: { ...subject, kind: subject.kind === 'pr' ? 'issue' : 'pr' },
          ...(input.op === 'workitem.comment.upsert'
            ? { comment, ...marked }
            : { labels: input.op === 'workitem.label.add' ? [input.name] : [] }),
        })
      )
    );
  } else if (mode === 'wrong-target') {
    process.stdout.write(
      JSON.stringify(answer(ref, { pr: { ...pr, number: ref.number + 1 }, ...textDigests }))
    );
  } else if (mode === 'mismatch') {
    process.stdout.write(
      JSON.stringify(Object.hasOwn(readReplies, input.op) ? readReplies[input.op]() : mismatched())
    );
  } else if (mode === 'registered-case') {
    // The forge answers in the case it has registered, whatever case was asked with.
    const registered = { host: repo.host.toUpperCase(), path: repo.path.toUpperCase() };
    process.stdout.write(
      JSON.stringify(answer(registered, { pr: { ...pr, repo: registered, head_repo: registered } }))
    );
  } else if (mode === 'no-evidence') {
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: false,
        error: { kind: 'forge_error', message: 'it did not work' },
      })
    );
    process.exit(1);
  } else if (mode === 'refused') {
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: false,
        error: { kind: 'conflict', message: 'the forge said no' },
        mutation: { op: input.op, target: input.repo ?? ref, outcome: 'refused' },
      })
    );
    process.exit(1);
  } else {
    process.stdout.write(JSON.stringify(applied()));
  }
}

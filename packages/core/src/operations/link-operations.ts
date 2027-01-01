/**
 * Recording and withdrawing a link between items (`archon link record`, `archon link withdraw`). The
 * implementations of their declarations in `./operator-declarations`; the operator table holds
 * them, and its `admin` permission is the one check of who may link.
 *
 * A link is a directed relation from one item to another that the engine stores and reports;
 * the item read shows it from both sides. The engine acts on a link in two places: an active
 * `part_of` gives an item that records no landing branch the branch of the item it is part of
 * (`item-landing.ts`), and a run-ended trigger with `linked` starts its stage on the items
 * linked to the ended run's item (`linked-starts.ts`).
 */
import {
  ItemLinkEndedError,
  ItemLinkNotFoundError,
  ItemLinkOutsideProjectError,
  ItemLinkSelfError,
  itemLinkKindSchema,
  itemLinkSchema,
  type ItemLink,
} from '@archon/workflows/schemas/item-link';
import type { ProjectRef } from '@archon/workflows/project-ref';
import { itemKeySchema } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { itemAct } from './item-act';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';
import {
  itemTargetSchema,
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  resolveTargetProject,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

export type LinkDeps = RunTargetDeps & {
  links: { store: Pick<IWorkflowStore, 'recordItemLink' | 'withdrawItemLink' | 'getWorkflowRun'> };
};

export const linkRecordRefusals = refusalSet({
  name: 'LinkRecordRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    z.object({ code: z.literal('self_link'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...notPermittedRefusals,
    ...projectTargetRefusals,
    self_link: {
      kind: 'invalid',
      meaning: 'Both keys name the same item. A link joins two different items.',
    },
  },
});

export const linkWithdrawRefusals = refusalSet({
  name: 'LinkWithdrawRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    z.object({ code: z.literal('unknown_link'), message: z.string() }),
    z.object({ code: z.literal('outside_project'), message: z.string() }),
    z.object({ code: z.literal('already_ended'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...notPermittedRefusals,
    ...projectTargetRefusals,
    unknown_link: {
      kind: 'unknown',
      meaning: 'No link has this id.',
    },
    outside_project: {
      kind: 'unknown',
      meaning: 'The link is from an item outside the named project, so it was not ended.',
    },
    already_ended: {
      kind: 'conflict',
      meaning: 'The link was already ended.',
    },
  },
});

const operation = operationOver<LinkDeps>();

/**
 * Record a link from the target item to `to`, writing either item on first use. The same
 * active link recorded again is returned with `created: false`.
 */
const linkRecord = operation(operatorDeclarations.linkRecord, {
  input: itemTargetSchema.extend({
    kind: itemLinkKindSchema.describe(
      'What the item is to the other: waits for it, is a piece of it, or a duplicate of it'
    ),
    to: itemKeySchema.describe('The item the link points at, in the same project'),
  }),
  result: z.object({ link: itemLinkSchema, created: z.boolean() }),
  refusals: {
    set: linkRecordRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'self_link'],
  },
  run: async (deps, input, actor, via) => {
    const { store } = deps.links;
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return linkRecordRefusals.refuse(project.refusal);
    try {
      const result = await store.recordItemLink({
        projectKey: project.project.key,
        fromKey: input.item,
        toKey: input.to,
        kind: input.kind,
        ...(await itemAct(store, actor, via)),
      });
      return { ok: true, result };
    } catch (error) {
      if (error instanceof ItemLinkSelfError)
        return linkRecordRefusals.refuse({ code: 'self_link', message: error.message });
      throw error;
    }
  },
});

/** End a link by its id, recording who ended it; its record stays and says so. */
const linkWithdraw = operation(operatorDeclarations.linkWithdraw, {
  input: z.strictObject({
    link: z.string().min(1).describe('The link to withdraw, by its id'),
    project: z
      .string()
      .min(1)
      .optional()
      .describe('Refuse unless the link is from an item of this project, by id, name or key'),
  }),
  result: z.object({ link: itemLinkSchema }),
  refusals: {
    set: linkWithdrawRefusals,
    codes: [
      'unknown_project',
      'project_ambiguous',
      'unknown_link',
      'outside_project',
      'already_ended',
    ],
  },
  run: async (deps, input, actor, via) => {
    const { store } = deps.links;
    let scope: ProjectRef | undefined;
    if (input.project !== undefined) {
      const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
      if (!project.ok) return linkWithdrawRefusals.refuse(project.refusal);
      scope = project.project;
    }
    let link: ItemLink;
    try {
      link = await store.withdrawItemLink({
        linkId: input.link,
        ...(scope === undefined ? {} : { projectKey: scope.key }),
        ...(await itemAct(store, actor, via)),
      });
    } catch (error) {
      if (error instanceof ItemLinkNotFoundError)
        return linkWithdrawRefusals.refuse({
          code: 'unknown_link',
          message: `No link '${input.link}'. An item's read lists its links with their ids (on the CLI: \`archon workflow runs --item <key> --json\` in its project; over HTTP: \`GET /api/items\`).`,
        });
      if (error instanceof ItemLinkOutsideProjectError)
        return linkWithdrawRefusals.refuse({
          code: 'outside_project',
          message: `Link '${input.link}' is from an item outside project ${scope?.name ?? error.projectKey}; it was not ended.`,
        });
      if (error instanceof ItemLinkEndedError)
        return linkWithdrawRefusals.refuse({ code: 'already_ended', message: error.message });
      throw error;
    }
    return { ok: true, result: { link } };
  },
});

/** The link operations; each is an entry on the operator table. */
export const linkOperationEntries = { linkRecord, linkWithdraw } as const;

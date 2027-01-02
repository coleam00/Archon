import { z } from 'zod';

/**
 * `pack` of a trigger file: which pack wrote it, for which repository, from which of its
 * bindings. `archon pack bindings` writes it, and `--apply` treats a file as its own only by
 * it, also when it names a repository the checkout was before a rename (`pack-apply-former` in
 * the CLI): a file without it was written by hand and is never replaced or removed by an apply.
 * `version` is the installed pack's commit, absent for a pack read or installed from
 * a folder.
 * `repository` also finds the binding an operator orders an item of that repository through
 * (`readOrderBindings` in core), so a file without `pack` takes no orders. `key` and `binding`
 * are the name a rule is fired by (`readRuleFiles` in core). A rule with `on` also follows only
 * runs that recorded this `key` (`followsWorkflow` in core). Unknown keys inside it are dropped:
 * provenance can gain a field without any binary refusing the file.
 *
 * `digest` is of the generated part of the file as the pack wrote it (`generatedDigest` in the
 * CLI). An apply reads a file whose generated part has another digest as edited by hand, and
 * keeps it. A file written before the field has none. It is stored in every install's files, so
 * a change to how it is computed makes each of them read as edited.
 *
 * `copy` is where the `--out` copy of a clock rule is. `archon trigger set` writes the choice there
 * too, so that it outlasts the registered file when the operator turns the rule off.
 *
 * `applied` and `byHand` mark a binding this install had. An apply writes `applied` on the file of
 * each trigger or event binding it offers; the operator's own command writes `byHand`: `trigger
 * add`, `event add`, or `trigger schedule remove`. A binding marked in `--out` that does not run
 * was turned off by the operator, and no apply turns it on again. `pack-apply-standing` in the
 * CLI owns that rule and what an unmarked file means. It reads the mark on the `--out` copy only;
 * a registered file can carry one too, where nothing reads it.
 */
export const triggerProvenanceSchema = z.object({
  key: z.string().min(1),
  repository: z.string().min(1),
  binding: z.string().min(1),
  version: z.string().min(1).optional(),
  digest: z.string().min(1).optional(),
  copy: z.string().min(1).optional(),
  applied: z.boolean().optional(),
  byHand: z.boolean().optional(),
});
export type TriggerProvenance = z.infer<typeof triggerProvenanceSchema>;

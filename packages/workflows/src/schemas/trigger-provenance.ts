import { z } from 'zod';

/**
 * `pack` of a trigger file: which pack wrote it, for which repository, from which of its
 * bindings. `archon pack bindings` writes it, and `--apply` treats a file as its own only by
 * it: a file without it was written by hand and is never replaced or removed by an apply.
 * `version` is the installed pack's commit, absent for a pack read from a folder.
 * `repository` also finds the binding an operator orders an item of that repository through
 * (`readOrderBindings` in core), so a file without `pack` takes no orders. Nothing else starts
 * by it. Unknown keys inside it are dropped: provenance can gain a field without any binary
 * refusing the file.
 *
 * `digest` is of the generated part of the file as the pack wrote it (`generatedDigest` in the
 * CLI). An apply reads a file whose generated part has another digest as edited by hand, and
 * keeps it. A file written before the field has none. It is stored in every install's files, so
 * a change to how it is computed makes each of them read as edited.
 *
 * `applied` marks an event binding file an apply wrote, and so a binding the install was offered:
 * one marked in `--out` and not registered was left out by the user. The apply offered every
 * event binding the pack had, so beside a marked file, a binding whose own file has no mark, or
 * that has no file, is new. An unmarked file edited by hand still counts as offered, since an
 * apply keeps it as it is. With no marked file at all, nothing says what was offered.
 */
export const triggerProvenanceSchema = z.object({
  key: z.string().min(1),
  repository: z.string().min(1),
  binding: z.string().min(1),
  version: z.string().min(1).optional(),
  digest: z.string().min(1).optional(),
  applied: z.boolean().optional(),
});
export type TriggerProvenance = z.infer<typeof triggerProvenanceSchema>;

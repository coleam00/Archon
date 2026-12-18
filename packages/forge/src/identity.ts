import { z } from 'zod';

const nonEmpty = z.string().trim().min(1);

/**
 * Whether `claim` is the bare host of the HTTPS authority `host` on its default port, which
 * is what `hostClaim` marks: the one rule the schema checks and a writer derives it from.
 */
export function isDefaultPortClaim(host: string, claim: string): boolean {
  const bare = claim.toLowerCase();
  try {
    const url = new URL(`https://${bare}`);
    return host.toLowerCase() === `${bare}:443` && url.host === bare && url.hostname === bare;
  } catch {
    return false;
  }
}

export const repoRefSchema = z
  .object({
    host: nonEmpty,
    path: nonEmpty,
    /**
     * The marker a reference written before `claimHost` existed carries. The schema keeps a
     * reference's shape, so a marker-only reference stays marker-only; `referenceClaim` reads
     * it as the claim it stands for.
     */
    hostClaim: z.literal(true).optional(),
    /**
     * The claim whose plugin and credential serve this repository when that is not the
     * repository's own host: an alias authority the plugin also claims, or the bare host of
     * an HTTPS remote on its default port. A `resolve` writes it, so the reads that follow
     * use the credential that resolved the remote, and dispatch reads it alone. `hostClaim`
     * is derived from it at write time for a reader that predates it.
     */
    claimHost: nonEmpty.optional(),
  })
  .refine(
    repo =>
      repo.claimHost !== undefined ||
      repo.hostClaim !== true ||
      isDefaultPortClaim(repo.host, repo.host.slice(0, -4)),
    'A host claim marker requires a bare host with an explicit :443 port'
  )
  .overwrite(repo => {
    if (repo.claimHost === undefined) return repo;
    // Derived, never read: a reader that predates `claimHost` needs the marker to agree
    // with it, and a marker that no longer does is dropped rather than left to mislead.
    if (isDefaultPortClaim(repo.host, repo.claimHost)) repo.hostClaim = true;
    else delete repo.hostClaim;
    return repo;
  });
export type RepoRef = z.infer<typeof repoRefSchema>;

/**
 * The claim a reference carries: `claimHost`, or the bare host an old marker-only reference
 * stands for. Every reader that selects a plugin or a credential asks here, so a reference
 * written before `claimHost` existed keeps resolving, and a reference keeps the shape it was
 * written with.
 */
export function referenceClaim(repo: {
  host: string;
  claimHost?: string;
  hostClaim?: true;
}): string | undefined {
  if (repo.claimHost !== undefined) return repo.claimHost;
  return repo.hostClaim === true ? repo.host.slice(0, -4) : undefined;
}

export const prRefSchema = z.object({
  repo: repoRefSchema,
  number: z.number().int().positive(),
});
export type PrRef = z.infer<typeof prRefSchema>;

export const workItemRefSchema = z.object({
  repo: repoRefSchema,
  number: z.number().int().positive(),
});
export type WorkItemRef = z.infer<typeof workItemRefSchema>;

export const forgeSubjectRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('issue'), ref: workItemRefSchema }),
  z.object({ kind: z.literal('pr'), ref: prRefSchema }),
]);
export type ForgeSubjectRef = z.infer<typeof forgeSubjectRefSchema>;

export const gitObjectIdSchema = nonEmpty;
/**
 * A sha256 hex digest, as every digest field of a forge write receipt is. The host does not
 * recompute every one, so the shape is what keeps a plugin from carrying text into the audit.
 */
export const contentDigestSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'must be a sha256 hex digest');

export const sourceActorAccountTypeSchema = z.enum(['user', 'bot', 'organization']);
export type SourceActorAccountType = z.infer<typeof sourceActorAccountTypeSchema>;

/**
 * `type` is the forge account's kind. Null means the forge does not say or the kind is none of
 * these. It is absent from records written before it existed, so a reader treats absence as
 * unknown.
 */
export const sourceActorSchema = z.object({
  host: nonEmpty,
  id: nonEmpty,
  login: nonEmpty.nullable(),
  type: sourceActorAccountTypeSchema.nullable().optional(),
});
export type SourceActor = z.infer<typeof sourceActorSchema>;
